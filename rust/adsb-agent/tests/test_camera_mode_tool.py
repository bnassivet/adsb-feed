"""The frontend-less copy of the desktop's setCameraMode client tool.

The desktop's useCopilotTools.ts is the source of truth; this pins that the
copy exists and that it keeps its verbs apart from OpenSky following and from
the one-off centerMapOn, so a frontend-less run picks the same tool.
"""

from adsb_agent.tools import TOOLS


def _tool(name: str) -> dict:
    for t in TOOLS:
        fn = t.get("function", t)
        if fn.get("name") == name:
            return fn
    raise AssertionError(f"{name} missing from TOOLS")


def test_set_camera_mode_is_mirrored_with_its_modes():
    fn = _tool("setCameraMode")
    params = fn["parameters"]
    assert params["required"] == ["mode"]
    assert params["properties"]["mode"]["enum"] == ["focus", "follow", "stop", "add", "remove"]
    assert "add an aircraft to the focus" in fn["description"]
    assert "id" in params["properties"]


def test_set_camera_mode_owns_camera_following_only():
    desc = _tool("setCameraMode")["description"]
    assert "follow" in desc.lower()
    assert "not OpenSky" in desc
    assert "centerMapOn" in desc
    assert "follow" not in _tool("centerMapOn")["description"].lower()
