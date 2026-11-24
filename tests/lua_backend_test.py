"""
Runs backend/rpc_functions.lua under LuaJIT (via lupa) with stand-ins for the Millennium
modules (logger, millennium, utils, fs). No JSON module is provided on purpose: the runtime names it
"json" while its typings say "cjson", so the backend must work without either. Checks the file-writing RPC
the frontend uses:
path safety, append vs overwrite, size limits, error strings instead of exceptions.

    pip install lupa
    python3 lua_backend_test.py
"""
import json
import os
import shutil
import sys
import tempfile
import unittest

from lupa.luajit21 import LuaRuntime

HERE = os.path.dirname(os.path.abspath(__file__))
LUA_FILE = os.path.join(HERE, "..", "backend", "rpc_functions.lua")

# Stand-ins written in Lua so method-call syntax (logger:info) behaves exactly as in Millennium.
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
  return { version = function() return "9.9.9" end }
end
package.preload["utils"] = function()
  return {
    getenv = function(name) return _ENV_TABLE[name] end,
    write_file = function(path, content)
      local f, err = io.open(path, "wb")
      if not f then return nil, err end
      f:write(content); f:close(); return true
    end,
    append_file = function(path, content)
      local f, err = io.open(path, "ab")
      if not f then return nil, err end
      f:write(content); f:close(); return true
    end,
  }
end
package.preload["fs"] = function()
  -- os.execute returns 0 on LuaJIT/5.1 and true on 5.2+ semantics; accept both
  local function succeeded(r) return r == 0 or r == true end
  return {
    join = function(...) return table.concat({...}, "/") end,
    create_directories = function(path)
      if succeeded(os.execute('test -d "' .. path .. '" 2>/dev/null')) then return false end
      if succeeded(os.execute('mkdir -p "' .. path .. '" 2>/dev/null')) then return true end
      return nil, "mkdir failed"
    end,
  }
end
function __logs() return logs end
"""


def new_runtime(home, extra_env=None):
    lua = LuaRuntime(unpack_returned_tuples=True)
    env = {"HOME": home}
    env.update(extra_env or {})
    lua.globals()._ENV_TABLE = lua.table_from(env)
    lua.execute(PRELUDE)
    with open(LUA_FILE, "r", encoding="utf-8") as fh:
        lua.execute(fh.read())
    return lua


class WriteReportTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="probe-home-")
        self.out = os.path.join(self.home, "millennium-overlay-probe")
        self.lua = new_runtime(self.home)
        self.write = self.lua.globals().write_report

    def tearDown(self):
        shutil.rmtree(self.home, ignore_errors=True)

    def read(self, name):
        with open(os.path.join(self.out, name), "r", encoding="utf-8") as fh:
            return fh.read()

    def test_writes_into_home_dir_and_returns_the_path(self):
        path = self.write("scan-0001-startup.json", '{"a":1}', False)
        self.assertEqual(path, os.path.join(self.out, "scan-0001-startup.json"))
        self.assertEqual(self.read("scan-0001-startup.json"), '{"a":1}')

    def test_overwrite_replaces_and_append_adds(self):
        self.write("f.json", "one", False)
        self.write("f.json", "two", False)
        self.assertEqual(self.read("f.json"), "two")
        self.write("events.ndjson", "a\n", True)
        self.write("events.ndjson", "b\n", True)
        self.assertEqual(self.read("events.ndjson"), "a\nb\n")

    def test_nil_append_behaves_as_overwrite(self):
        self.write("g.json", "x", None)
        self.write("g.json", "y", None)
        self.assertEqual(self.read("g.json"), "y")

    def test_path_traversal_is_neutralised(self):
        for hostile in ["../escape.txt", "../../etc/passwd", "a/b/c.txt", "..\\..\\win.ini", "/abs/path.txt", ".hidden", "...", "x/../../y"]:
            result = self.write(hostile, "data", False)
            self.assertFalse(str(result).startswith("ERROR"), (hostile, result))
            self.assertTrue(os.path.realpath(result).startswith(os.path.realpath(self.out) + os.sep), (hostile, result))
        # nothing was created outside the output directory
        self.assertFalse(os.path.exists(os.path.join(self.home, "escape.txt")))
        self.assertEqual(set(os.listdir(self.home)), {"millennium-overlay-probe"})

    def test_hidden_and_empty_names_are_rejected_or_sanitised(self):
        self.assertTrue(str(self.write("", "x", False)).startswith("ERROR"))
        self.assertTrue(str(self.write(None, "x", False)).startswith("ERROR"))
        result = self.write(".bashrc", "x", False)
        self.assertEqual(os.path.basename(result), "bashrc")
        result = self.write("....", "x", False)  # a run of dots is rewritten, never used as a path
        self.assertEqual(os.path.basename(result), "_")

    def test_long_names_are_truncated(self):
        result = self.write("a" * 500 + ".json", "x", False)
        self.assertLessEqual(len(os.path.basename(result)), 96)

    def test_oversized_single_write_is_refused_with_an_error_string(self):
        result = self.write("big.json", "x" * (2 * 1024 * 1024 + 1), False)
        self.assertTrue(str(result).startswith("ERROR: content too large"))
        self.assertFalse(os.path.exists(os.path.join(self.out, "big.json")))

    def test_session_budget_is_enforced(self):
        chunk = "x" * (2 * 1024 * 1024)
        results = [str(self.write("c%d.json" % i, chunk, False)) for i in range(40)]
        self.assertFalse(results[0].startswith("ERROR"))
        self.assertTrue(any(r.startswith("ERROR: session write limit reached") for r in results))
        ok = [r for r in results if not r.startswith("ERROR")]
        self.assertEqual(len(ok), 32)  # 64 MiB / 2 MiB

    def test_unwritable_location_returns_error_instead_of_throwing(self):
        blocked = os.path.join(self.home, "file-not-dir")
        with open(blocked, "w") as fh:
            fh.write("x")
        lua = new_runtime(blocked)  # HOME points at a regular file: mkdir must fail
        result = lua.globals().write_report("a.json", "x", False)
        self.assertTrue(str(result).startswith("ERROR"), result)

    def test_non_string_content_is_coerced(self):
        self.write("n.json", 12345, False)
        self.assertEqual(self.read("n.json"), "12345")


class HomeDirResolutionTests(unittest.TestCase):
    def test_falls_back_to_userprofile_when_home_is_missing(self):
        profile = tempfile.mkdtemp(prefix="probe-profile-")
        try:
            lua = new_runtime(None, {"HOME": None, "USERPROFILE": profile})
            path = lua.globals().write_report("w.json", "x", False)
            self.assertTrue(path.startswith(os.path.join(profile, "millennium-overlay-probe")), path)
        finally:
            shutil.rmtree(profile, ignore_errors=True)

    def test_probe_info_reports_dir_and_version(self):
        home = tempfile.mkdtemp(prefix="probe-home-")
        try:
            lua = new_runtime(home)
            info = json.loads(lua.globals().probe_info())
            self.assertEqual(info, {"dir": os.path.join(home, "millennium-overlay-probe"), "millennium": "9.9.9"})
        finally:
            shutil.rmtree(home, ignore_errors=True)

    def test_probe_info_is_valid_json_for_awkward_paths(self):
        # a Windows-style profile path with backslashes, a quote and a control character
        awkward = 'C:\\Users\\me "x"\ttab'
        lua = new_runtime(None, {"HOME": None, "USERPROFILE": awkward})
        info = json.loads(lua.globals().probe_info())
        self.assertEqual(info["dir"], awkward + "/millennium-overlay-probe")

    def test_backend_needs_no_json_module(self):
        lua = new_runtime(tempfile.mkdtemp(prefix="probe-home-"))
        for name in ("json", "cjson"):
            ok = lua.eval('(pcall(require, "%s"))' % name)
            self.assertFalse(ok, "the test prelude must not provide %s" % name)


if __name__ == "__main__":
    unittest.main(verbosity=2)
