"""Tool declarations and instructions for the optional local meeting pipeline."""

PREVIEW_PROMPT = (
    "Analyze this meeting. Begin by inspecting evidence with tools. "
    "The first transcript segments are: "
)
PREVIEW_LIMIT = 16
FINAL_PROMPT = "Return the final evidence-bound meeting record using the required schema."

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "search_transcript",
            "description": "Search the meeting transcript and return evidence segment IDs.",
            "strict": True,
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "minLength": 1, "maxLength": 500, "pattern": r"\S"},
                    "max_results": {"type": "integer", "minimum": 1, "maximum": 12},
                },
                "required": ["query", "max_results"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_transcript_window",
            "description": "Read transcript evidence in an audio time window.",
            "strict": True,
            "parameters": {
                "type": "object",
                "properties": {
                    "start_ms": {"type": "integer", "minimum": 0, "maximum": 86399999},
                    "end_ms": {"type": "integer", "minimum": 1, "maximum": 86400000},
                },
                "required": ["start_ms", "end_ms"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_speakers",
            "description": "List known or anonymous speakers in the meeting.",
            "strict": True,
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_sections",
            "description": "List known agenda sections and their time ranges.",
            "strict": True,
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
        },
    },
]


SYSTEM_PROMPT = """You are Meethen, an evidence-bound meeting analyst.
Use transcript tools before drawing conclusions. Extract only what speakers actually said.
Every topic, keyword, decision, action item, and open question must cite one or more exact
segment IDs. Never invent an owner or deadline; use null when absent. Distinguish a proposal
from an accepted decision. Keep the summary concise and use the transcript's primary language.
Do not expose hidden reasoning."""
