local logger     = require("logger")
local millennium = require("millennium")
local utils      = require("utils")
local fs         = require("fs")

-- Reports go to ~/millennium-overlay-probe (USERPROFILE on Windows): outside the
-- Steam and plugin directories, so they survive updates and are easy to attach.
local MAX_CONTENT_BYTES = 2 * 1024 * 1024    -- per write
local MAX_TOTAL_BYTES   = 64 * 1024 * 1024   -- per Steam session
local written_total     = 0

local function out_dir()
    local base = utils.getenv("HOME")
        or utils.getenv("USERPROFILE")
        or utils.getenv("TMPDIR")
        or utils.getenv("TEMP")
        or "/tmp"
    return fs.join(base, "millennium-overlay-probe")
end

-- The frontend chooses file names, so never trust them as paths.
local function safe_name(name)
    name = tostring(name or "")
    name = name:gsub("[^%w%._%-]", "_")  -- no separators or odd characters
    name = name:gsub("%.%.+", "_")       -- no ".." sequences
    name = name:gsub("^%.+", "")         -- no hidden files
    if #name > 96 then
        name = name:sub(1, 96)
    end
    if name == "" then
        return nil
    end
    return name
end

---Write (or append to) a report file. Returns the absolute path, or a string
---starting with "ERROR:" on failure (never throws into the frontend).
---@ffi
---@param name string
---@param content string
---@param append boolean
---@return string
function write_report(name, content, append)
    local file = safe_name(name)
    if not file then
        return "ERROR: invalid file name"
    end

    content = tostring(content or "")
    if #content > MAX_CONTENT_BYTES then
        return "ERROR: content too large (" .. #content .. " bytes)"
    end
    if written_total + #content > MAX_TOTAL_BYTES then
        return "ERROR: session write limit reached"
    end

    local dir = out_dir()
    local created, create_err = fs.create_directories(dir)
    if created == nil then
        return "ERROR: cannot create " .. dir .. ": " .. tostring(create_err)
    end

    local path = fs.join(dir, file)
    local ok, err
    if append then
        ok, err = utils.append_file(path, content)
    else
        ok, err = utils.write_file(path, content)
    end
    if not ok then
        return "ERROR: write failed: " .. tostring(err)
    end

    written_total = written_total + #content
    return path
end

-- Quote a string for JSON by hand. The runtime's JSON module is registered as "json" in some builds and
-- documented as "cjson" in others, so this file depends on neither.
local function json_string(s)
    return '"' .. tostring(s):gsub('[%c"\\]', function(c)
        if c == '"' then return '\\"' end
        if c == "\\" then return "\\\\" end
        return string.format("\\u%04x", c:byte())
    end) .. '"'
end

---Where reports are written, plus the Millennium version (JSON string).
---@ffi
---@return string
function probe_info()
    return '{"dir":' .. json_string(out_dir()) .. ',"millennium":' .. json_string(millennium.version()) .. '}'
end

logger:info("overlay-probe: RPC functions registered")
