#!/usr/bin/env bash
# After Claude Code: one branch + PR per changed repo, then POST the result to the API. Claude never holds a push token.
set -uo pipefail
cd "$GITHUB_WORKSPACE"
post() { curl -fsS -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H 'content-type: application/json' "$API/agent/bug-fix-runs/$RUN_ID" -d "$1"; }
RES=ticket/result.json
STATE=$(jq -r '.state // empty' "$RES" 2>/dev/null)
if [ "$STATE" != "done" ]; then
  REASON=$(jq -r '.reason // empty' "$RES" 2>/dev/null)
  REASON=${REASON:0:1900}
  [ -z "$REASON" ] && REASON="The agent stopped without a result (timeout, usage limit or error). See the run log."
  KIND=needs_human; [ -z "$STATE" ] && KIND=failed
  post "$(jq -n --arg s "$KIND" --arg r "$REASON" --arg u "$RUN_URL" '{state:$s, reason:$r, runUrl:$u}')"
  exit 0
fi

TITLE=$(jq -r '.report.title // (.report.description | split("\n")[0])' ticket/ticket.json | cut -c1-60)
BRANCH="bugfix/${CODE}-${RUN_ID:0:8}"
SUMMARY=$(jq -r '(.summary // "")[:3900]' "$RES")
printf '%s\n\nRoot cause: %s\n\nTests: %s\n\nReport: %s\n' "$SUMMARY" "$(jq -r '.rootCause // "-"' "$RES")" "$(jq -r '.tests // "-"' "$RES")" "$CODE" > ticket/pr-body.md
declare -A REPO=([backend]="$BACKEND_REPO" [cms]="$CMS_REPO" [app]="$APP_REPO")
PRS='[]'
for r in backend cms app; do
  cd "$GITHUB_WORKSPACE/$r"
  git restore --staged . 2>/dev/null
  [ -z "$(git status --porcelain)" ] && continue
  git checkout -b "$BRANCH"
  git add -A
  git -c user.name="$GIT_NAME" -c user.email="$GIT_EMAIL" commit -q -m "fix: $CODE $TITLE"
  # the checkouts keep no credentials (persist-credentials: false): the token is used for this push only
  if ! git push -q "https://x-access-token:${GH_TOKEN}@github.com/${REPO[$r]}.git" "$BRANCH"; then post "$(jq -n --arg r "Could not push $r" --arg u "$RUN_URL" '{state:"failed", reason:$r, runUrl:$u}')"; exit 0; fi
  URL=$(gh pr create --repo "${REPO[$r]}" --base main --head "$BRANCH" --title "fix: $CODE $TITLE" --body-file "$GITHUB_WORKSPACE/ticket/pr-body.md")
  PRS=$(jq -c --arg r "$r" --argjson n "${URL##*/}" '. + [{repo:$r, number:$n}]' <<<"$PRS")
done
cd "$GITHUB_WORKSPACE"
if [ "$PRS" = "[]" ]; then
  post "$(jq -n --arg u "$RUN_URL" '{state:"needs_human", reason:"The agent finished but changed no files", runUrl:$u}')"
  exit 0
fi
post "$(jq -n --argjson p "$PRS" --arg s "$SUMMARY" --arg u "$RUN_URL" --argjson t "$(jq -c '[.releaseTarget[]? | select(. == "backend" or . == "cms" or . == "app")]' "$RES")" \
  '{state:"pr_open", prs:$p, summary:$s, runUrl:$u} + (if ($t | length) > 0 then {releaseTarget:$t} else {} end)')"
