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
    # Node can colorize values such as the boolean from admin reset-db on a TTY.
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

proc reset_test_wallet {} {
    assert_json [cli_output kc new-wallet] {.version == 1}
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

proc finish_cli_test {{credentials false}} {
    global argv
    if {[cli_output admin reset-db] ne "true"} {
        error "Database reset finished without confirmation"
    }

    switch -- [lindex $argv 0] {
        --local - --ci-json {
            exec docker compose exec -T keymaster rm -f /app/keymaster/data/wallet.json 2>@stderr
        }
        --ci-redis {
            exec docker compose exec -T redis redis-cli flushall 2>@stderr
        }
        default { return }
    }
    if {$credentials} {
        exec docker compose exec -T cli rm -f /app/share/qa-credential-final.json 2>@stderr
        file delete -- qa-credential.json qa-credential-final.json
    }
}
