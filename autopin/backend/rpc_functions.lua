local logger = require("logger")

local KNOWN = { "notes", "browser" }

---The auto-pin settings as a JSON string, e.g. {"notes":true,"browser":true}. Never throws: if the
---settings file is broken, every window falls back to the default (true).
---@ffi
---@return string
function get_settings()
    local ok, settings = pcall(require, "autopin_settings")
    if not ok or type(settings) ~= "table" then
        logger:warn("overlay-autopin: cannot read autopin_settings.lua, using defaults: " .. tostring(settings))
        settings = {}
    end

    local parts = {}
    for _, key in ipairs(KNOWN) do
        local value = settings[key]
        if type(value) ~= "boolean" then
            value = true
        end
        parts[#parts + 1] = '"' .. key .. '":' .. tostring(value)
    end
    return "{" .. table.concat(parts, ",") .. "}"
end

logger:info("overlay-autopin: RPC functions registered")
