local logger     = require("logger")
local millennium = require("millennium")

-- defines get_settings (exposed to the frontend via @ffi)
require("rpc_functions")

local function on_load()
    logger:info("overlay-autopin: backend loaded (Millennium " .. millennium.version() .. ")")
    millennium.ready()
end

local function on_unload()
    logger:info("overlay-autopin: backend unloaded")
end

return {
    on_load   = on_load,
    on_unload = on_unload,
}
