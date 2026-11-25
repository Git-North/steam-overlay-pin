--[[
End-to-end test of backend/cli_socket.lua under real LuaJIT, with the overlay-pin CLI
(https://github.com/Git-North/overlay-pin, built with its build.sh) and raw socket clients (python3) connecting to it.

Millennium's backend event loop is imitated as in src/lua_host/rpc.cc: millennium.start_coroutine queues a
coroutine, millennium.yield_readable(fd) parks it until poll() reports POLLIN on that fd. The frontend
(millennium.call_frontend_method) is a stand-in that records requests and returns canned answers.

    OVERLAY_PIN_JAR=/path/to/overlay-pin.jar luajit cli_socket_test.lua   (from tests/; needs java and python3)
    OVERLAY_PIN_JAR=... npm run test:socket      (same, LUAJIT=/path/to/luajit if it is not on PATH)
]]

local ffi = require("ffi")
io.stdout:setvbuf("no")

local HERE = (arg and arg[0] or ""):match("^(.*)[/\\]") or "."
local BACKEND = HERE .. "/../backend"
local JAR = os.getenv("OVERLAY_PIN_JAR")
if not JAR or JAR == "" or not io.open(JAR, "rb") then
    io.stderr:write("set OVERLAY_PIN_JAR to a built overlay-pin.jar (https://github.com/Git-North/overlay-pin, ./build.sh)\n")
    os.exit(2)
end
local TMP = os.getenv("TMPDIR") or "/tmp"
math.randomseed(os.time() + math.floor(os.clock() * 1e6) + tonumber(tostring({}):match("0x(%x+)") or "0", 16) % 1e6)
local WORK = (TMP:gsub("/$", "")) .. "/ap-sock-test-" .. tostring(os.time()) .. "-" .. tostring(math.random(1e6))
os.execute("mkdir -p '" .. WORK .. "'")
local SOCK = WORK .. "/s.sock" -- short: sun_path is 104 bytes on macOS

package.path = BACKEND .. "/?.lua;" .. package.path

ffi.cdef [[
    typedef struct { int fd; short events; short revents; } t_pollfd;
    int poll(t_pollfd *fds, unsigned long n, int timeout);
]]
if ffi.os == "OSX" then
    ffi.cdef [[ int mode_of(const char *p) __asm__("stat"); ]]
end

-- environment the backend reads
local env = { OVERLAY_AUTOPIN_SOCKET = SOCK }
local real_getenv = os.getenv
os.getenv = function(k)
    if env[k] ~= nil then return env[k] or nil end
    return real_getenv(k)
end

local logs = {}
package.preload["logger"] = function()
    return {
        info = function(_, m) logs[#logs + 1] = "I " .. tostring(m) end,
        warn = function(_, m) logs[#logs + 1] = "W " .. tostring(m) end,
        error = function(_, m) logs[#logs + 1] = "E " .. tostring(m) end,
    }
end
package.preload["fs"] = function()
    return { create_directories = function(d) os.execute("mkdir -p '" .. d .. "'") return true end }
end
-- Millennium preloads lua-cjson as "json"; a tiny encoder is enough for json_error
package.preload["json"] = function()
    return {
        encode = function(t)
            local parts = {}
            for k, v in pairs(t) do
                local val = type(v) == "string" and string.format("%q", v):gsub("\\\n", "\\n") or tostring(v)
                parts[#parts + 1] = string.format("%q", k) .. ":" .. val
            end
            return "{" .. table.concat(parts, ",") .. "}"
        end,
    }
end

-- the imitation event loop. Like Millennium (rpc.cc), it keeps only raw pointers to parked coroutines: the tables
-- are weak, and tick() runs a full GC first. A coroutine the backend does not keep alive itself disappears here,
-- just as it would be freed (and later resumed after free) in Millennium.
local pending = setmetatable({}, { __mode = "v" })
local watches = setmetatable({}, { __mode = "v" })
local frontend_calls = {}
local frontend = function(_, line) return '{"ok":true}' end

local millennium = {
    start_coroutine = function(co) pending[co] = co end,
    yield_readable = function(fd)
        assert(coroutine.running(), "yield_readable outside a coroutine")
        watches[fd] = coroutine.running()
        return coroutine.yield()
    end,
    call_frontend_method = function(name, params)
        frontend_calls[#frontend_calls + 1] = { name = name, line = params[1] }
        return frontend(name, params[1])
    end,
}
package.preload["millennium"] = function() return millennium end

local function resume(co)
    local ok, err = coroutine.resume(co)
    if not ok then error("coroutine error: " .. tostring(err)) end
end

local function tick(ms)
    collectgarbage("collect")
    while next(pending) do
        local batch = {}
        for _, co in pairs(pending) do batch[#batch + 1] = co end
        pending = setmetatable({}, { __mode = "v" })
        for _, co in ipairs(batch) do resume(co) end
    end
    local list = {}
    for fd in pairs(watches) do list[#list + 1] = fd end
    if #list == 0 then return end
    local fds = ffi.new("t_pollfd[?]", #list)
    for i, fd in ipairs(list) do
        fds[i - 1].fd = fd
        fds[i - 1].events = 1 -- POLLIN
    end
    local n = ffi.C.poll(fds, #list, ms)
    if n <= 0 then return end
    for i = 0, #list - 1 do
        if bit.band(fds[i].revents, 1) ~= 0 then
            local co = watches[fds[i].fd]
            watches[fds[i].fd] = nil
            resume(co)
        end
    end
end

---Run a shell command; true if it exited 0 (os.execute returns 0 or true depending on LuaJIT's 5.2 compat).
local function sh_ok(cmd)
    local r = os.execute(cmd)
    return r == 0 or r == true
end

local function exists(p)
    local f = io.open(p, "r")
    if f then f:close() return true end
    -- a socket can't be opened with io.open on every OS; ask the shell
    return sh_ok("test -e '" .. p .. "'")
end

local function read_file(p)
    local f = io.open(p, "rb")
    if not f then return nil end
    local s = f:read("*a")
    f:close()
    return s
end

local job_id = 0
---Start a shell command in the background; returns a function that runs the event loop until it exits and gives
---back exit code, stdout, stderr.
local function spawn(cmd)
    job_id = job_id + 1
    local base = WORK .. "/job" .. job_id
    os.execute("(" .. cmd .. " > '" .. base .. ".out' 2> '" .. base .. ".err'; echo $? > '" .. base .. ".code') &")
    return function(timeout_s)
        local deadline = os.time() + (timeout_s or 30)
        while not read_file(base .. ".code") or read_file(base .. ".code") == "" do
            if os.time() > deadline then error("job timed out: " .. cmd) end
            tick(20)
        end
        tick(0)
        return tonumber(read_file(base .. ".code")), read_file(base .. ".out") or "", read_file(base .. ".err") or ""
    end
end

local function cli(args, extra_env)
    return spawn((extra_env or "") .. "java -jar '" .. JAR .. "' --socket '" .. SOCK .. "' " .. args)
end

local function raw_client(py)
    local script = WORK .. "/client" .. (job_id + 1) .. ".py"
    local f = assert(io.open(script, "w"))
    f:write("import socket, sys\ns = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\ns.connect(" ..
        string.format("%q", SOCK) .. ")\n" .. py)
    f:close()
    return spawn("python3 -I '" .. script .. "'")
end

-- tiny test runner
local passed, failed = 0, 0
local ONLY = real_getenv("ONLY")
local function test(name, fn)
    if ONLY and not name:find(ONLY, 1, true) and not name:find("^start ") then return end
    frontend_calls = {}
    frontend = function() return '{"ok":true}' end
    local ok, err = xpcall(fn, debug.traceback)
    if ok then
        passed = passed + 1
        print("ok   " .. name)
    else
        failed = failed + 1
        print("FAIL " .. name .. "\n     " .. tostring(err):gsub("\n", "\n     "))
    end
end
local function eq(a, b, what)
    if a ~= b then error((what or "value") .. ": expected " .. tostring(b) .. ", got " .. tostring(a), 2) end
end
local function has(s, needle, what)
    if not tostring(s):find(needle, 1, true) then
        error((what or "text") .. " does not contain " .. string.format("%q", needle) .. ":\n" .. tostring(s), 2)
    end
end

------------------------------------------------------------------------------------------------ tests

local cli_socket = require("cli_socket")

test("socket_path follows the per-OS rule and the override", function()
    local function getenv(t) return function(k) return t[k] end end
    eq(cli_socket.socket_path(getenv({ OVERLAY_AUTOPIN_SOCKET = "/x/y.sock", HOME = "/h" })), "/x/y.sock")
    if ffi.os == "OSX" then
        eq(cli_socket.socket_path(getenv({ HOME = "/h" })), "/h/Library/Application Support/Millennium/overlay-autopin.sock")
    elseif ffi.os == "Linux" then
        eq(cli_socket.socket_path(getenv({ HOME = "/h", XDG_RUNTIME_DIR = "/run/user/1" })), "/run/user/1/overlay-autopin.sock")
        eq(cli_socket.socket_path(getenv({ HOME = "/h" })), "/h/.local/share/millennium/overlay-autopin.sock")
    end
    local p, why = cli_socket.socket_path(getenv({}))
    eq(p, nil)
    assert(why)
end)

test("a too-long path is refused without throwing", function()
    env.OVERLAY_AUTOPIN_SOCKET = WORK .. "/" .. string.rep("x", 200) .. ".sock"
    local ok, why = cli_socket.start(millennium, require("logger"))
    env.OVERLAY_AUTOPIN_SOCKET = SOCK
    eq(ok, false)
    has(why, "too long")
    has(logs[#logs], "cli socket not started")
end)

test("a Millennium without yield_readable is refused without throwing", function()
    local ok, why = cli_socket.start({ call_frontend_method = millennium.call_frontend_method }, require("logger"))
    eq(ok, false)
    has(why, "yield_readable")
end)

test("start never removes a regular file at the socket path", function()
    local f = assert(io.open(SOCK, "w"))
    f:write("precious")
    f:close()
    local ok, why = cli_socket.start(millennium, require("logger"))
    eq(ok, false)
    has(why, "exists and is not a socket")
    eq(read_file(SOCK), "precious", "the file was changed")
    os.remove(SOCK)
end)

test("start replaces a stale socket and listens, readable by this user only", function()
    -- a socket file left behind by a process that exited without removing it
    sh_ok("python3 -I -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' '" .. SOCK .. "'")
    eq(sh_ok("test -S '" .. SOCK .. "'"), true, "stale socket made")
    eq(cli_socket.start(millennium, require("logger")), true)
    eq(cli_socket.path(), SOCK)
    has(logs[#logs], "listening on " .. SOCK)
    local p = io.popen("ls -l '" .. SOCK .. "'")
    local line = p:read("*l")
    p:close()
    eq(line:sub(1, 10), "srw-------", "socket mode")
end)

test("parked coroutines survive garbage collection (Millennium keeps no reference to them)", function()
    for _ = 1, 3 do
        collectgarbage("collect")
        tick(10)
    end
    local code = cli("status")(15)
    eq(code, 0)
end)

test("CLI list: one request line reaches the frontend, the answer is printed", function()
    frontend = function()
        return '{"ok":true,"overlayOpen":false,"appId":1091500,"windows":[{"window":"notes","pinned":true,"pinButton":true},{"window":"browser","pinned":false,"pinButton":true}]}'
    end
    local code, out, err = cli("list")()
    eq(code, 0, "exit code (stderr: " .. err .. ")")
    eq(#frontend_calls, 1, "frontend calls")
    eq(frontend_calls[1].name, "remoteCommand")
    eq(frontend_calls[1].line, '{"cmd":"list"}')
    has(out, "overlay closed, game 1091500")
    has(out, "notes        pinned")
    has(out, "browser      not pinned")
end)

test("CLI pin --no-refresh sends the window and refresh:false", function()
    frontend = function()
        return '{"ok":true,"cmd":"pin","overlayOpen":false,"results":[{"window":"notes","before":false,"pinned":true,"changed":true}],"refreshed":false}'
    end
    local code, out = cli("pin NOTES --no-refresh")()
    eq(code, 0)
    eq(frontend_calls[1].line, '{"cmd":"pin","window":"notes","refresh":false}')
    has(out, "notes        pinned")
    has(out, "the change shows the next time it closes: --no-refresh")
end)

test("CLI unpin all with an overlay refresh", function()
    frontend = function()
        return '{"ok":true,"cmd":"unpin","overlayOpen":false,"results":[{"window":"notes","before":true,"pinned":false,"changed":true},{"window":"browser","before":false,"pinned":false,"changed":false}],"refreshed":true}'
    end
    local code, out = cli("unpin all")()
    eq(code, 0)
    eq(frontend_calls[1].line, '{"cmd":"unpin","window":"all"}')
    has(out, "notes        unpinned")
    has(out, "browser      already unpinned")
    has(out, "flashed it open and shut")
end)

test("a failure answer from the frontend: exit 1 and the error on stderr", function()
    frontend = function() return '{"ok":false,"error":"no timer window is open; open it once in the overlay (Shift+Tab)"}' end
    local code, _, err = cli("pin timer")()
    eq(code, 1)
    has(err, "no timer window is open")
end)

test("frontend not loaded: the backend answers with an error instead of hanging", function()
    frontend = function() return nil, "frontend not loaded yet!" end
    local code, _, err = cli("status")()
    eq(code, 1)
    has(err, "frontend: frontend not loaded yet!")
end)

test("frontend call throws: still an error answer", function()
    frontend = function() error("boom") end
    local code, _, err = cli("status")()
    eq(code, 1)
    has(err, "backend:")
    has(err, "boom")
end)

test("--json prints the raw answer", function()
    frontend = function() return '{"ok":true,"started":true}' end
    local code, out = cli("status --json")()
    eq(code, 0)
    eq(out, '{"ok":true,"started":true}\n')
end)

test("quotes and non-ASCII in a request arrive intact", function()
    frontend = function(_, line) return line end
    local wait = raw_client([[
s.sendall('{"cmd":"x","note":"\\"q\\" ünï 🎮"}\n'.encode())
print(s.makefile('rb').readline().decode().strip())
]])
    local code, out, err = wait()
    eq(code, 0, "python (stderr: " .. err .. ")")
    eq(out, '{"cmd":"x","note":"\\"q\\" ünï 🎮"}\n')
end)

test("a client that never sends does not block other clients", function()
    local idle = raw_client("import time\ntime.sleep(3)\n")
    tick(200)
    local code = cli("status")()
    eq(code, 0)
    eq(idle(), 0)
    tick(50)
end)

test("a request without a newline is answered when the client stops sending", function()
    local code, out = raw_client([[
s.sendall(b'{"cmd":"status"}')
s.shutdown(socket.SHUT_WR)
print(s.makefile('rb').readline().decode().strip())
]])()
    eq(code, 0)
    eq(frontend_calls[1].line, '{"cmd":"status"}')
    eq(out, '{"ok":true}\n')
end)

test("an oversized request is refused", function()
    local code, out = raw_client([[
try:
    s.sendall(b'x' * 200000)
except OSError:
    pass
print(s.makefile('rb').readline().decode().strip())
]])()
    eq(code, 0)
    eq(#frontend_calls, 0)
    has(out, "request too large")
end)

test("a client that disconnects early does not break the server", function()
    local code = raw_client("s.close()\n")()
    eq(code, 0)
    tick(100)
    eq(#frontend_calls, 0, "a connection without a request must not reach the frontend")
    local code2 = raw_client([[
s.sendall(b'{"cmd":"list"}\n')
s.close()
]])()
    eq(code2, 0)
    tick(100)
    -- a client that closes right after sending may be gone before accept (then it is dropped), so 0 or 1
    assert(#frontend_calls <= 1, "frontend calls: " .. #frontend_calls)
    eq(cli("status")(), 0)
end)

test("several requests in a row", function()
    for i = 1, 5 do
        local code = cli("status")()
        eq(code, 0, "request " .. i)
    end
    eq(#frontend_calls, 5)
end)

test("stop removes the socket; the CLI then reports it unreachable (exit 3)", function()
    cli_socket.stop()
    eq(exists(SOCK), false, "socket file still there")
    local code, _, err = cli("list")()
    eq(code, 3)
    has(err, "no plugin socket")
end)

os.execute("rm -rf '" .. WORK .. "'")
print(string.format("\n%d passed, %d failed", passed, failed))
os.exit(failed == 0 and 0 or 1)
