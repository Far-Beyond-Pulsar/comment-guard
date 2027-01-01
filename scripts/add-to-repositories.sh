#!/usr/bin/env bash
# Adds the comment guard's workflow to every public repository of the organization that lacks it.
#
#   scripts/add-to-repositories.sh                    says what it would do
#   scripts/add-to-repositories.sh --apply            does it, with a commit on each default branch
#   scripts/add-to-repositories.sh --apply NAME ...   only these repositories
#
# With `--replace` first, it also overwrites a copy that differs from the one here, except Pulsar-Native's,
# which holds the job that the others call.
#
# Needs `gh`, signed in as someone who can write to the repositories. Running it again is safe: without
# `--replace` it never changes a repository that already has the file. Forks without issues are left alone,
# because they follow another project's main branch.
# `Template-Blank` is left alone too: new games start as a copy of it, and the workflow would go with them.
set -euo pipefail

owner=Far-Beyond-Pulsar
file=.github/workflows/comment-guard.yml
template="$(dirname "${BASH_SOURCE[0]}")/../$file"

replace=false
if [[ "${1:-}" == --replace ]]; then
  replace=true
  shift
fi
apply=false
if [[ "${1:-}" == --apply ]]; then
  apply=true
  shift
fi

if (($#)); then
  names=("$@")
else
  # `gh` on Windows can end lines with a carriage return.
  mapfile -t names < <(gh api --paginate "orgs/$owner/repos?type=public&per_page=100" \
    --jq '.[] | select((.archived or .disabled or .name == "Template-Blank" or (.fork and (.has_issues | not))) | not) | .name' | tr -d '\r' | sort)
fi

added=0 present=0 failed=()
for name in "${names[@]}"; do
  repository="repos/$owner/$name"
  # Each repository sweeps at its own minute, so that they don't all ask for a machine at once.
  minute=$(($(printf %s "$name" | cksum | cut -d' ' -f1) % 60))
  cron="s/- cron: .*/- cron: \"$minute * * * *\"/"
  sha=
  # The answer tells an absent file (404) from a repository that can't be read.
  if answer=$(gh api "$repository/contents/$file" --jq .sha 2>&1); then
    if ! $replace || [[ "$name" == Pulsar-Native || "${answer%$'\r'}" == "$(sed "$cron" "$template" | git hash-object --stdin)" ]]; then
      present=$((present + 1))
      continue
    fi
    sha=${answer%$'\r'}
  elif [[ "$answer" != *"HTTP 404"* ]] || ! gh api "$repository/commits?per_page=1" --silent 2>/dev/null; then
    failed+=("$name (empty, or can't be read)")
    continue
  fi
  if ! $apply; then
    if [[ -n "$sha" ]]; then echo "would replace: $name"; else echo "would add: $name"; fi
    added=$((added + 1))
    continue
  fi
  content=$(sed "$cron" "$template" | base64 | tr -d '\r\n')
  # `[skip ci]`: nothing that a build reads has changed.
  if gh api -X PUT "$repository/contents/$file" --silent -f content="$content" ${sha:+-f sha="$sha"} -f message="Add or update the comment guard [skip ci]

It hides comments by outsiders that contain a command which downloads and runs
code, and alerts the owners. See https://github.com/$owner/comment-guard

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_015BX6ww7AzSXKSqhUbaCKsy"; then
    echo "written: $name"
    added=$((added + 1))
  else
    failed+=("$name (the commit was refused)")
  fi
  sleep 1 # GitHub asks for a pause between writes
done

echo "$added added or replaced, $present left as they were, ${#failed[@]} failed."
if ((${#failed[@]})); then
  printf '  %s\n' "${failed[@]}"
  exit 1
fi
