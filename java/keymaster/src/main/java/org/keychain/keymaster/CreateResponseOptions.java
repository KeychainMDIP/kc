package org.keychain.keymaster;

import java.util.List;

public class CreateResponseOptions extends EncryptOptions {
    public Integer retries;
    public Integer delay;
    // Held credential DID per challenge request; null or an omitted trailing entry selects automatically.
    public List<String> credentialDids;
    // Verification defaults to publishing receipts. Ignored during response creation.
    public Boolean publish;

    public CreateResponseOptions() {}
}
