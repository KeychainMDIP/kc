# A match before EOF can hide an error later in the command or race the next one.
proc cli_output {command args} {
    global timeout
    spawn bash $command {*}$args
    match_max 65536
    expect {
        timeout { error "$command $args timed out" }
        full_buffer { error "$command $args exceeded the output buffer" }
        eof { set output [string trim $expect_out(buffer)] }
    }
    if {[lrange [wait] 2 end] ne {0 0}} {
        error "$command $args failed"
    }
    # Node can colorize values on a TTY.
    return [regsub -all {\x1b\[[0-9;]*m} $output ""]
}

proc expect_kc {expected args} {
    set actual [cli_output kc {*}$args]
    if {$actual ne $expected} {
        error "kc $args expected '$expected', got '$actual'"
    }
}

proc kc_did {args} {
    set did [cli_output kc {*}$args]
    if {![regexp {^did:test:[a-zA-Z0-9]+$} $did]} {
        error "kc $args did not return a DID"
    }
    return $did
}

# Require one complete JSON result and a passing predicate.
proc assert_json {output predicate args} {
    exec jq -es {*}$args [format {length == 1 and (.[0] | (%s))} $predicate] << $output > /dev/null
}

proc assert_new_wallet {wallet} {
    assert_json $wallet {
        .version == 1 and .counter == 0 and .ids == {} and
        all(..; . != null) and
        (.seed.mnemonicEnc | [.salt, .iv, .data] | all(type == "string" and length > 0))
    }
}

proc reset_test_wallet {} {
    set wallet [cli_output kc new-wallet]
    assert_new_wallet $wallet
    return $wallet
}

proc resolve_test_key {did} {
    set result [cli_output kc resolve-id]
    assert_json $result {
        .didDocument as $doc | $doc.verificationMethod[0] as $key |
        $doc.id == $did and $doc["@context"] != null and
        $key.controller == $did and ($key.id | startswith("#key-")) and $key.type != null and
        ($doc.authentication | type == "array" and index($key.id) != null) and
        ($key.publicKeyJwk | [.kty, .crv, .x, .y] | all(type == "string" and length > 0))
    } --arg did $did
    return [exec jq -c {.didDocument.verificationMethod[0]} << $result]
}

proc issue_test_credential {} {
    kc_did create-id -r local qa-issue-creds
    kc_did create-schema -n nickname-template share/schema/social-media.json
    set bound [cli_output kc bind-credential nickname-template qa-issue-creds]
    assert_json $bound {(.credential | type) == "object"}
    exec jq {.credential.nickname = "qa"} << $bound > qa-credential-final.json
    exec docker compose cp qa-credential-final.json cli:/app/share 2>@stderr
    return [kc_did issue-credential share/qa-credential-final.json]
}

proc assert_credential {output revealed} {
    assert_json $output {
        .["@context"] != null and .type != null and .issuer != null and
        .validFrom != null and .credentialSubject.id != null and .signature.value != null and
        (if $revealed then .credential.nickname == "qa" else has("credential") and .credential == null end)
    } --argjson revealed $revealed
}

proc finish_cli_test {{credentials false}} {
    global argv
    cli_output -c {
        KC_GATEKEEPER_RESET_DB=true docker compose up -d --no-deps --force-recreate gatekeeper || exit 1
        until [ "$(curl -fsS "http://localhost:${KC_GATEKEEPER_PORT:-4224}/api/v1/ready?role=writer")" = true ]; do
            sleep 1
        done
    }

    switch -- [lindex $argv 0] {
        --local - --ci-json {
            exec docker compose exec -T keymaster rm -f /app/keymaster/data/wallet.json 2>@stderr
        }
        --ci-redis {
            exec docker compose exec -T redis redis-cli del wallet 2>@stderr
        }
        default { return }
    }
    if {$credentials} {
        exec docker compose exec -T cli rm -f /app/share/qa-credential-final.json 2>@stderr
        file delete -- qa-credential-final.json
    }
}
