import os
from pathlib import Path
import tomllib
from uuid import uuid4


def write_prompt() -> None:
    config = Path(__file__).resolve().parents[2] / ".pr_agent.toml"
    with config.open("rb") as source:
        prompt = tomllib.load(source)["pr_reviewer"]["extra_instructions"]
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("PR-Agent extra_instructions must be a non-empty string")

    delimiter = f"PR_AGENT_PROMPT_{uuid4().hex}"
    output = Path(os.environ["GITHUB_OUTPUT"])
    with output.open("a", encoding="utf-8") as destination:
        destination.write(f"prompt<<{delimiter}\n{prompt}\n{delimiter}\n")


if __name__ == "__main__":
    write_prompt()
