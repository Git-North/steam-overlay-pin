"""
Runs backend/rpc_functions.lua under LuaJIT (via lupa) with stand-ins for the Millennium modules (logger,
millennium). Checks get_settings, the one RPC the frontend uses: valid JSON, defaults, bad values ignored,
a broken settings file falls back to defaults instead of throwing.

    pip install lupa
    python3 lua_backend_test.py
"""
import json
import os
import unittest

from lupa.luajit21 import LuaRuntime

HERE = os.path.dirname(os.path.abspath(__file__))
BACKEND = os.path.join(HERE, "..", "backend")

PRELUDE = r"""
local logs = {}
package.preload["logger"] = function()
  return {
    info = function(self, m) logs[#logs + 1] = "I " .. tostring(m) end,
    warn = function(self, m) logs[#logs + 1] = "W " .. tostring(m) end,
    error = function(self, m) logs[#logs + 1] = "E " .. tostring(m) end,
  }
end
package.preload["millennium"] = function()
  return { version = function() return "9.9.9" end, ready = function() end }
end
function __logs() return logs end
"""


def runtime(settings_source=None):
    """A Lua runtime with the backend loaded. settings_source replaces autopin_settings.lua when given."""
    lua = LuaRuntime(unpack_returned_tuples=True)
    lua.execute(PRELUDE)
    if settings_source is None:
        with open(os.path.join(BACKEND, "autopin_settings.lua"), "r", encoding="utf-8") as fh:
            settings_source = fh.read()
    lua.globals()._SETTINGS_SRC = settings_source
    lua.execute('package.preload["autopin_settings"] = function() return assert(loadstring(_SETTINGS_SRC))() end')
    with open(os.path.join(BACKEND, "rpc_functions.lua"), "r", encoding="utf-8") as fh:
        lua.execute(fh.read())
    return lua


class GetSettingsTests(unittest.TestCase):
    def test_shipped_settings_enable_both_windows(self):
        self.assertEqual(json.loads(runtime().globals().get_settings()), {"notes": True, "browser": True})

    def test_a_window_can_be_disabled(self):
        lua = runtime("return { notes = true, browser = false }")
        self.assertEqual(json.loads(lua.globals().get_settings()), {"notes": True, "browser": False})

    def test_non_boolean_and_missing_values_use_the_default(self):
        lua = runtime('return { notes = "no", unknown = false }')
        self.assertEqual(json.loads(lua.globals().get_settings()), {"notes": True, "browser": True})

    def test_broken_settings_file_falls_back_instead_of_throwing(self):
        for src in ["this is not lua", "error('boom')", "return 42"]:
            lua = runtime(src)
            self.assertEqual(json.loads(lua.globals().get_settings()), {"notes": True, "browser": True}, src)
            self.assertTrue(any(str(l).startswith("W ") for l in lua.globals()["__logs"]().values()), src)

    def test_main_loads_and_calls_ready(self):
        lua = runtime()
        lua.execute('package.path = "%s/?.lua;" .. package.path' % BACKEND.replace("\\", "/"))
        with open(os.path.join(BACKEND, "main.lua"), "r", encoding="utf-8") as fh:
            plugin = lua.execute(fh.read())
        plugin.on_load()
        plugin.on_unload()


if __name__ == "__main__":
    unittest.main(verbosity=2)
