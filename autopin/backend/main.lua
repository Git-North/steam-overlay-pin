local logger     = require("logger")
local millennium = require("millennium")

-- defines get_settings (exposed to the frontend via @ffi)
require("rpc_functions")
-- the overlay-pin CLI's socket
local cli_socket = require("cli_socket")

local function on_load()
    logger:info("overlay-autopin: backend loaded (Millennium " .. millennium.version() .. ")")
    millennium.ready()
    cli_socket.start(millennium, logger)
end

local function on_unload()
    cli_socket.stop()
    logger:info("overlay-autopin: backend unloaded")
end

return {
    on_load   = on_load,
    on_unload = on_unload,
}
