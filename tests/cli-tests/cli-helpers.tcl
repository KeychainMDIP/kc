proc reset_test_wallet {} {
    global timeout
    spawn bash kc new-wallet
    expect {
        -re {"version"\s*:\s*1} { send_user "\n✅ Wallet Reset Complete!\n" }
        timeout { error "Wallet reset timed out" }
        eof { error "Wallet reset finished without a version 1 wallet" }
    }
}

proc finish_cli_test {{credentials false}} {
    global argv timeout
    spawn bash admin reset-db
    expect {
        "true" { send_user "\n✅ DB Reset Complete!\n" }
        timeout { error "Database reset timed out" }
        eof { error "Database reset finished without confirmation" }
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
