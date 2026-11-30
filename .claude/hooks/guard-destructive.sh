#!/usr/bin/env bash
# PreToolUse guard for the Bash tool (LendFlow project).
# Added after the 2026-11-30 incident in which a pattern-matched
# `docker volume ls -q | grep rehearsal | xargs docker volume rm`
# deleted another project's (ProjectSiargao) Docker volumes.
#
#  * DENY  – global cleanup that can never be scoped to LendFlow
#            (system/volume/container/image/network/builder prune,
#            pattern-piped deletes via xargs, docker compose down -v).
#  * ASK   – any other destructive Docker / Supabase / database / backup
#            command: the user must approve it explicitly in the prompt.
cmd=$(jq -r '.tool_input.command // empty')
[ -z "$cmd" ] && exit 0
c=$(printf '%s' "$cmd" | tr '\n' ' ')

emit() { # $1 = deny|ask, $2 = reason
  jq -n --arg d "$1" --arg r "$2" \
    '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:$d,permissionDecisionReason:$r}}'
  exit 0
}

# --- never allowed: global / pattern-based cleanup -----------------------
if printf '%s' "$c" | grep -Eiq 'docker[[:space:]]+(system|volume|container|image|network|builder|buildx)[[:space:]]+prune|docker[[:space:]]+buildx[[:space:]]+prune'; then
  emit deny "BLOCKED (LendFlow isolation rule): global Docker prune is never allowed. It affects other projects' resources."
fi
if printf '%s' "$c" | grep -Eiq 'xargs[^|;&]*(docker|supabase|rm[[:space:]]|dropdb|psql)'; then
  emit deny "BLOCKED (LendFlow isolation rule): piping a list into xargs for docker/supabase/rm/database commands is not allowed. Name each LendFlow resource explicitly and ask the user first."
fi
if printf '%s' "$c" | grep -Eiq 'docker[[:space:]]+(compose|-compose)[^;&|]*[[:space:]]down[^;&|]*(-v|--volumes)|docker-compose[^;&|]*[[:space:]]down[^;&|]*(-v|--volumes)'; then
  emit deny "BLOCKED (LendFlow isolation rule): docker compose down -v deletes volumes. Ask the user first and name the exact volumes."
fi
if printf '%s' "$c" | grep -Eiq '\$\((docker|podman)[^)]*(ls|ps)[^)]*-[a-z]*q'; then
  if printf '%s' "$c" | grep -Eiq 'docker[[:space:]]+(rm|rmi|volume[[:space:]]+rm|container[[:space:]]+rm|network[[:space:]]+rm|image[[:space:]]+rm)'; then
    emit deny "BLOCKED (LendFlow isolation rule): deleting Docker resources from a computed list is not allowed."
  fi
fi

# --- needs the user's explicit approval -----------------------------------
reason=""
printf '%s' "$c" | grep -Eiq 'docker[[:space:]]+(volume|container|network|image)[[:space:]]+rm|docker[[:space:]]+(rm|rmi)([[:space:]]|$)' \
  && reason="deletes Docker volumes/containers/images/networks"
printf '%s' "$c" | grep -Eiq 'supabase[[:space:]]+stop[^;&|]*--no-backup' \
  && reason="supabase stop --no-backup deletes the stack's data volumes"
printf '%s' "$c" | grep -Eiq 'supabase[[:space:]]+db[[:space:]]+reset' \
  && reason="supabase db reset wipes a database"
printf '%s' "$c" | grep -Eiq 'supabase[[:space:]]+(db[[:space:]]+push|migration[[:space:]]+(up|repair)|functions[[:space:]]+(deploy|delete)|projects[[:space:]]+delete|storage[[:space:]]+rm)' \
  && reason="changes a Supabase project (deploy / migration / delete)"
printf '%s' "$c" | grep -Eiq '(^|[[:space:];&|])dropdb([[:space:]]|$)|drop[[:space:]]+(database|schema)|truncate[[:space:]]+(table[[:space:]]+)?[a-z_."]+' \
  && reason="drops or truncates database objects"
printf '%s' "$c" | grep -Eiq 'rm[[:space:]]+-[a-z]*[rf][^;&|]*(backup|LendFlow-backups|siargao|\.supabase|supabase/|Library/Caches/lendflow)' \
  && reason="deletes backup or Supabase data folders"
printf '%s' "$c" | grep -Eiq 'colima[[:space:]]+(delete|prune)' \
  && reason="deletes the Colima VM and every project's Docker data"

if [ -n "$reason" ]; then
  emit ask "APPROVAL REQUIRED (LendFlow isolation rule): this command $reason. Confirm it targets LendFlow resources only, named explicitly."
fi
exit 0
