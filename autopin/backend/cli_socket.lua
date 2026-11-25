-- A Unix-domain socket for the overlay-pin CLI (https://github.com/Git-North/overlay-pin). Each connection sends one JSON request line;
-- it is handed to the frontend (remoteCommand in frontend/index.tsx) and the JSON answer is written back as one
-- line, then the connection is closed.
--
-- Uses LuaJIT's ffi for the socket calls and Millennium's millennium.start_coroutine / millennium.yield_readable,
-- so nothing blocks the backend while waiting: the backend's event loop polls the socket and resumes the
-- coroutine when it is readable. libc on macOS and Linux, ws2_32 (AF_UNIX, Windows 10 1803+) on Windows.
--
-- Socket path (the CLI computes the same one):
--   $OVERLAY_AUTOPIN_SOCKET if set, else
--   macOS    ~/Library/Application Support/Millennium/overlay-autopin.sock
--   Linux    $XDG_RUNTIME_DIR/overlay-autopin.sock, or ~/.local/share/millennium/overlay-autopin.sock
--   Windows  %LOCALAPPDATA%\Millennium\overlay-autopin.sock

local M = {}

local MAX_REQUEST = 64 * 1024

local ffi_ok, ffi = pcall(require, "ffi")
local IS_WIN = ffi_ok and ffi.os == "Windows"
local IS_MAC = ffi_ok and ffi.os == "OSX"

local C
local consts
local cdef_done = false

local function define()
    if cdef_done then return end
    cdef_done = true
    if IS_WIN then
        ffi.cdef [[
            typedef uintptr_t ap_SOCKET;
            typedef struct { uint16_t sun_family; char sun_path[108]; } ap_sockaddr_un;
            int __stdcall WSAStartup(uint16_t version, void *data);
            int __stdcall WSAGetLastError(void);
            ap_SOCKET __stdcall socket(int af, int type, int protocol);
            int __stdcall bind(ap_SOCKET s, const void *addr, int len);
            int __stdcall listen(ap_SOCKET s, int backlog);
            ap_SOCKET __stdcall accept(ap_SOCKET s, void *addr, void *len);
            int __stdcall recv(ap_SOCKET s, char *buf, int len, int flags);
            int __stdcall send(ap_SOCKET s, const char *buf, int len, int flags);
            int __stdcall closesocket(ap_SOCKET s);
            int __stdcall ioctlsocket(ap_SOCKET s, long cmd, unsigned long *arg);
        ]]
        C = ffi.load("ws2_32")
        consts = { AF_UNIX = 1, SOCK_STREAM = 1, WOULDBLOCK = { [10035] = true }, SEND_FLAGS = 0 }
    else
        ffi.cdef [[
            typedef int ap_SOCKET;
            int socket(int domain, int type, int protocol);
            int bind(int fd, const void *addr, unsigned int len);
            int listen(int fd, int backlog);
            int accept(int fd, void *addr, void *len);
            long recv(int fd, void *buf, size_t n, int flags);
            long send(int fd, const void *buf, size_t n, int flags);
            int close(int fd);
            int chmod(const char *path, unsigned int mode);
            int fcntl(int fd, int cmd, ...);
            int setsockopt(int fd, int level, int name, const void *value, unsigned int len);
            char *strerror(int errnum);
        ]]
        if IS_MAC then
            ffi.cdef [[ typedef struct { uint8_t sun_len; uint8_t sun_family; char sun_path[104]; } ap_sockaddr_un; ]]
            -- O_NONBLOCK 0x4; SO_NOSIGPIPE keeps a closed client from killing the backend with SIGPIPE
            consts = { AF_UNIX = 1, SOCK_STREAM = 1, F_GETFL = 3, F_SETFL = 4, O_NONBLOCK = 0x4,
                       SOL_SOCKET = 0xffff, SO_NOSIGPIPE = 0x1022, WOULDBLOCK = { [35] = true }, SEND_FLAGS = 0 }
        else
            ffi.cdef [[ typedef struct { uint16_t sun_family; char sun_path[108]; } ap_sockaddr_un; ]]
            -- MSG_NOSIGNAL 0x4000 on send does what SO_NOSIGPIPE does on macOS
            consts = { AF_UNIX = 1, SOCK_STREAM = 1, F_GETFL = 3, F_SETFL = 4, O_NONBLOCK = 0x800,
                       WOULDBLOCK = { [11] = true }, SEND_FLAGS = 0x4000 }
        end
        C = ffi.C
    end
end

local function last_error()
    if IS_WIN then return C.WSAGetLastError() end
    return ffi.errno()
end

local function error_text(code)
    if IS_WIN then return "WSA error " .. tostring(code) end
    local ok, s = pcall(function() return ffi.string(C.strerror(code)) end)
    return (ok and s or "errno") .. " (" .. tostring(code) .. ")"
end

local function invalid(s)
    if IS_WIN then return s == ffi.cast("ap_SOCKET", -1) end
    return s < 0
end

local function as_fd(s)
    return tonumber(ffi.cast("uintptr_t", s))
end

local function close_socket(s)
    if IS_WIN then C.closesocket(s) else C.close(s) end
end

local function set_nonblocking(s)
    if IS_WIN then
        local arg = ffi.new("unsigned long[1]", 1)
        return C.ioctlsocket(s, ffi.cast("long", -2147195266) --[[ FIONBIO 0x8004667e ]], arg) == 0
    end
    local flags = C.fcntl(s, consts.F_GETFL)
    if flags < 0 then return false end
    return C.fcntl(s, consts.F_SETFL, ffi.cast("int", bit.bor(flags, consts.O_NONBLOCK))) == 0
end

---macOS: make send() on a closed connection fail with EPIPE instead of raising SIGPIPE, which would kill the
---backend. Set on the listener (accepted sockets inherit it) and again on each client. Returns false if it could
---not be set: macOS refuses setsockopt on a socket whose peer already shut it down, so such a client is dropped.
---Linux uses MSG_NOSIGNAL on every send instead; Windows has no SIGPIPE.
local function no_sigpipe(s)
    if not IS_MAC then return true end
    local one = ffi.new("int[1]", 1)
    return C.setsockopt(s, consts.SOL_SOCKET, consts.SO_NOSIGPIPE, one, 4) == 0
end

---The socket path for this OS (see the top of this file). Returns nil and a reason when none can be built.
function M.socket_path(getenv)
    getenv = getenv or os.getenv
    local override = getenv("OVERLAY_AUTOPIN_SOCKET")
    if override and override ~= "" then return override end
    if IS_WIN then
        local base = getenv("LOCALAPPDATA")
        if not base or base == "" then return nil, "LOCALAPPDATA is not set" end
        return base .. "\\Millennium\\overlay-autopin.sock"
    end
    local home = getenv("HOME")
    if IS_MAC then
        if not home or home == "" then return nil, "HOME is not set" end
        return home .. "/Library/Application Support/Millennium/overlay-autopin.sock"
    end
    local runtime = getenv("XDG_RUNTIME_DIR")
    if runtime and runtime ~= "" then return runtime .. "/overlay-autopin.sock" end
    if not home or home == "" then return nil, "neither XDG_RUNTIME_DIR nor HOME is set" end
    return home .. "/.local/share/millennium/overlay-autopin.sock"
end

local function parent_dir(path)
    return path:match("^(.*)[/\\][^/\\]+$")
end

local function ensure_dir(dir)
    if not dir or dir == "" then return end
    local ok, fs = pcall(require, "fs")
    if ok and type(fs) == "table" and fs.create_directories then
        pcall(fs.create_directories, dir)
    end
end

local state = { listener = nil, path = nil, running = false }

-- Every coroutine handed to Millennium, until it finishes. millennium.start_coroutine and millennium.yield_readable
-- keep only a raw lua_State pointer (no registry reference), so a parked coroutine nothing in Lua refers to gets
-- garbage-collected, and Millennium later resumes freed memory: the backend crashed in lj_str_new in real Steam.
local live = {}

---Run fn in a coroutine driven by Millennium's event loop, kept alive until it returns or fails.
local function spawn(millennium, logger, what, fn)
    local co
    co = coroutine.create(function()
        local ok, e = pcall(fn)
        live[co] = nil
        if not ok then logger:warn("overlay-autopin: cli socket: " .. what .. ": " .. tostring(e)) end
    end)
    live[co] = true
    millennium.start_coroutine(co)
end

local function send_all(s, data)
    local buf = ffi.cast("const char *", data)
    local sent, total = 0, #data
    local stalls = 0
    while sent < total do
        local n = tonumber(C.send(s, buf + sent, total - sent, consts.SEND_FLAGS))
        if n and n > 0 then
            sent = sent + n
        else
            local err = last_error()
            -- answers are small, so a full send buffer is unexpected; give up rather than spin
            if not consts.WOULDBLOCK[err] then return false end
            stalls = stalls + 1
            if stalls > 1000 then return false end
        end
    end
    return true
end

local function json_error(message)
    local ok, json = pcall(require, "json")
    if ok and json and json.encode then return json.encode({ ok = false, error = message }) end
    return '{"ok":false,"error":"' .. message:gsub('[%c"\\]', " ") .. '"}'
end

---Answer one request line. `call` is millennium.call_frontend_method (replaceable in tests).
function M.answer(line, call)
    local ok, result, err = pcall(call, "remoteCommand", { line })
    if not ok then return json_error("backend: " .. tostring(result)) end
    if type(result) ~= "string" then
        return json_error("frontend: " .. tostring(err or "no answer (is the plugin's frontend loaded?)"))
    end
    return result
end

local function serve_client(s, millennium, logger)
    local chunks, size = {}, 0
    local buf = ffi.new("char[4096]")
    while true do
        local n = tonumber(C.recv(s, buf, 4096, 0))
        if n and n > 0 then
            local piece = ffi.string(buf, n)
            chunks[#chunks + 1] = piece
            size = size + n
            if piece:find("\n", 1, true) then break end
            if size > MAX_REQUEST then
                send_all(s, json_error("request too large") .. "\n")
                close_socket(s)
                return
            end
        elseif n == 0 then
            break -- client finished sending without a newline: use what arrived
        else
            local err = last_error()
            if not consts.WOULDBLOCK[err] then
                close_socket(s)
                return
            end
            millennium.yield_readable(as_fd(s))
        end
    end
    if size == 0 then
        close_socket(s) -- connected and left without a request: nothing to ask the frontend
        return
    end
    local line = table.concat(chunks):match("^[^\n]*") or ""
    line = line:gsub("\r$", "")
    local answer = M.answer(line, millennium.call_frontend_method)
    if not send_all(s, answer .. "\n") then
        logger:warn("overlay-autopin: cli socket: could not send the answer")
    end
    close_socket(s)
end

local function accept_loop(millennium, logger)
    while state.running do
        millennium.yield_readable(as_fd(state.listener))
        if not state.running then return end
        while true do
            local client = C.accept(state.listener, nil, nil)
            if invalid(client) then
                local err = last_error()
                if not consts.WOULDBLOCK[err] then
                    logger:warn("overlay-autopin: cli socket: accept failed: " .. error_text(err))
                end
                break
            end
            set_nonblocking(client)
            if not no_sigpipe(client) then
                close_socket(client) -- already disconnected
            else
                spawn(millennium, logger, "request failed", function()
                    local ok, e = pcall(serve_client, client, millennium, logger)
                    if not ok then
                        pcall(close_socket, client)
                        error(e, 0)
                    end
                end)
            end
        end
    end
end

---Start listening. Never throws: returns true, or false and the reason (which is also logged).
function M.start(millennium, logger)
    local ok, result, reason = pcall(function()
        if not ffi_ok then return false, "LuaJIT ffi is not available" end
        if type(millennium.yield_readable) ~= "function" or type(millennium.start_coroutine) ~= "function" then
            return false, "this Millennium has no millennium.yield_readable (needs Millennium with async I/O)"
        end
        define()
        local path, why = M.socket_path()
        if not path then return false, why end

        if IS_WIN then
            local wsadata = ffi.new("uint8_t[1024]")
            local rc = C.WSAStartup(0x0202, wsadata)
            if rc ~= 0 then return false, "WSAStartup failed: " .. tostring(rc) end
        end

        local addr = ffi.new("ap_sockaddr_un")
        if #path >= ffi.sizeof(addr.sun_path) then
            return false, "socket path is too long (" .. #path .. " bytes): " .. path
        end
        ensure_dir(parent_dir(path))
        -- Remove a socket file left by a previous Steam run, but never a regular file or folder that happens to be
        -- at that path (OVERLAY_AUTOPIN_SOCKET can point anywhere). A socket can't be opened like a file (ENXIO on
        -- Linux, EOPNOTSUPP on macOS), so anything io.open can open is left alone.
        local existing = io.open(path, "rb")
        if existing then
            existing:close()
            return false, path .. " exists and is not a socket; not removing it"
        end
        os.remove(path)

        local s = C.socket(consts.AF_UNIX, consts.SOCK_STREAM, 0)
        if invalid(s) then return false, "socket() failed: " .. error_text(last_error()) end
        no_sigpipe(s)
        if IS_MAC then addr.sun_len = ffi.sizeof(addr) end
        addr.sun_family = consts.AF_UNIX
        ffi.copy(addr.sun_path, path)
        if C.bind(s, addr, ffi.sizeof(addr)) ~= 0 then
            local err = error_text(last_error())
            close_socket(s)
            return false, "bind(" .. path .. ") failed: " .. err
        end
        if not IS_WIN then C.chmod(path, tonumber("600", 8)) end -- only this user may connect
        if C.listen(s, 128) ~= 0 then -- room for bursts: macOS refuses Unix-socket connects once the backlog is full
            local err = error_text(last_error())
            close_socket(s)
            os.remove(path)
            return false, "listen() failed: " .. err
        end
        set_nonblocking(s)

        state.listener, state.path, state.running = s, path, true
        spawn(millennium, logger, "stopped", function() accept_loop(millennium, logger) end)
        return true, path
    end)
    if not ok then
        logger:warn("overlay-autopin: cli socket not started: " .. tostring(result))
        return false, tostring(result)
    end
    if not result then
        logger:warn("overlay-autopin: cli socket not started: " .. tostring(reason))
        return false, reason
    end
    logger:info("overlay-autopin: cli socket listening on " .. tostring(reason))
    return true
end

---Stop answering and remove the socket file. The listening socket is left open on purpose: the accept coroutine
---is still registered with Millennium's poll loop, and a closed fd there would make the loop spin (poll reports
---POLLNVAL, which never resumes the coroutine). on_unload runs when the backend process is about to exit, which
---closes it anyway.
function M.stop()
    if not state.running then return end
    state.running = false
    if state.path then os.remove(state.path) end
    state.path = nil
end

function M.path()
    return state.path
end

return M
