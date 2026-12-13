"""The frontend-less copy of the desktop's centerMapOn client tool.

The desktop's useCopilotTools.ts is the source of truth; this pins that the
copy exists and that it and panMapTo split the verbs the same way, so a
frontend-less run picks the same tool as a real one.
"""

from adsb_agent.tools import TOOLS


def _tool(name: str) -> dict:
    for t in TOOLS:
        fn = t.get("function", t)
        if fn.get("name") == name:
            return fn
    raise AssertionError(f"{name} missing from TOOLS")


def test_center_map_on_is_mirrored_with_its_targets():
    fn = _tool("centerMapOn")
    params = fn["parameters"]
    assert params["required"] == ["target"]
    assert params["properties"]["target"]["enum"] == ["selection", "track", "vessel", "receiver"]
    assert "id" in params["properties"]
    assert "selected aircraft" in fn["description"].lower()


def test_pan_map_to_is_for_coordinates_only():
    desc = _tool("panMapTo")["description"]
    assert "coordinates" in desc.lower()
    assert "aircraft" not in desc.lower()
    assert "centerMapOn" in desc
