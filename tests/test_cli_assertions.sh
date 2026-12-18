#!/usr/bin/env bash
# Exercise the real runner and JUnit reporting without a wallet or Docker.
set -euo pipefail
tests=$(cd "$(dirname "$0")" && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
export PATH="$scratch:$PATH"

mkdir cli-tests
cp "$tests/cli-tests/cli-helpers.tcl" cli-tests/
# Keep the timeout case fast.
echo 'set timeout 1' >> cli-tests/cli-helpers.tcl
cat > kc <<'STUB'
#!/usr/bin/env bash
case "$1" in
    new-wallet|create-wallet|show-wallet)
        wallet='{"version":1,"seed":{"mnemonicEnc":{"salt":"s","iv":"i","data":"d"}},"counter":0,"ids":{}}'
        if [[ $1 == new-wallet ]]; then
            echo "$wallet"
        else
            case "$scenario" in
                null) echo '{"seed": null}' ;;
                missing) jq 'del(.seed.mnemonicEnc.iv)' <<< "$wallet" ;;
                stale) jq '.seed.mnemonicEnc.data = "other"' <<< "$wallet" ;;
                malformed) echo "${wallet%?}" ;;
                multiple) printf '%s\n' "$wallet" "$wallet" ;;
                *) echo "$wallet" ;;
            esac
        fi ;;
    create-id)
        echo "$4" > alias
        if [[ $scenario != empty-setup ]]; then echo did:test:123; fi ;;
    remove-id)
        case "$scenario" in
            wrong) printf '\033[31mnothing]]>\033[0m\n' ;;
            empty) ;;
            timeout) sleep 3 ;;
            nonzero) echo 'ID qa removed'; exit 1 ;;
            *) printf '\033[33mID qa removed\033[39m\n' ;;
        esac ;;
    list-ids) echo "$(<alias)  <<< current" ;;
    add-name|remove-name) echo OK ;;
    list-names)
        if [[ $scenario == error-object ]]; then echo '{"error":"failed"}'; else echo '{}'; fi ;;
    *) exit 1 ;;
esac
STUB
cat > curl <<'STUB'
#!/usr/bin/env bash
[[ $* == "-fsS http://localhost:${KC_GATEKEEPER_PORT:-4224}/api/v1/ready?role=writer" ]] || exit 1
echo ready >> cleanup
echo true
STUB
cat > docker <<'STUB'
#!/usr/bin/env bash
if [[ $2 == up ]]; then
    [[ $KC_GATEKEEPER_RESET_DB == true ]] || exit 1
    if [[ $scenario == reset-failed ]]; then exit 1; fi
fi
echo "$*" >> cleanup
STUB
chmod +x kc curl docker

check_case() {
    local script=test_cli_$1.expect mode=$3 failures=$4 status=0
    export scenario=$2
    rm -f cli-tests/*.expect cleanup test-results/cli-tests.xml
    cp "$tests/cli-tests/$script" cli-tests/
    bash "$tests/run_cli_tests.sh" "$mode" > output || status=$?
    if [[ $status != "$failures" ]] ||
       ! python3 - "$script" "$failures" <<'PYTHON'
import sys
from xml.etree import ElementTree

_, name, failures = sys.argv
suite = ElementTree.parse("test-results/cli-tests.xml").find("testsuite")
case, = suite.findall("testcase")
if (suite.get("tests") != "1" or suite.get("failures") != failures
        or case.get("name") != name or len(case.findall("failure")) != int(failures)):
    sys.exit("Incorrect JUnit result for " + name)
PYTHON
    then
        cat output
        exit 1
    fi
    local reset='compose up -d --no-deps --force-recreate gatekeeper'
    if [[ $failures == 1 ]]; then
        [[ ! -e cleanup ]]
    elif [[ $mode == --ci-redis ]]; then
        diff -u cleanup <(printf '%s\n' "$reset" ready 'compose exec -T redis redis-cli del wallet')
    else
        diff -u cleanup <(printf '%s\n' "$reset" ready 'compose exec -T keymaster rm -f /app/keymaster/data/wallet.json')
    fi
}

for scenario in wrong empty empty-setup nonzero timeout reset-failed; do
    check_case remove_id "$scenario" --ci-redis 1
done
check_case remove_id success --ci-redis 0
check_case remove_name error-object --ci-redis 1
check_case remove_name success --ci-redis 0
for mode in --local --ci-json --ci-redis; do
    check_case list_dids success "$mode" 0
done

for scenario in null missing malformed multiple stale; do
    check_case show_wallet "$scenario" --ci-json 1
done
check_case show_wallet success --ci-json 0
check_case create_wallet stale --ci-json 1
check_case create_wallet success --ci-json 0
