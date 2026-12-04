from pathlib import Path

from pr_agent.tools.pr_reviewer import PRReviewer

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures" / "pr-agent"


def load_fixture(filename: str) -> str:
    return (FIXTURES / filename).read_text(encoding="utf-8")


def verify_review_output() -> None:
    parsed = PRReviewer._load_valid_review_yaml(load_fixture("quoted-code-valid.yaml"))
    issue = parsed["review"]["key_issues_to_review"][0]
    if issue["issue_header"] != "Keep user.type == 'User' unchanged.":
        raise AssertionError("Literal block changed the quoted source")

    for filename in ("quoted-code-invalid.yaml", "empty-review.yaml"):
        try:
            PRReviewer._load_valid_review_yaml(load_fixture(filename))
        except ValueError as error:
            if "non-empty review mapping" not in str(error):
                raise
        else:
            raise AssertionError("Malformed prediction was accepted")

    print("Pinned PR-Agent parser accepted literal blocks and rejected malformed reviews.")


if __name__ == "__main__":
    verify_review_output()
