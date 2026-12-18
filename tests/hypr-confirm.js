import assert from 'node:assert/strict';
import GatekeeperClient from '@mdip/gatekeeper/client';
import Keymaster from '@mdip/keymaster';
import WalletJson from '@mdip/keymaster/wallet/json';
import CipherNode from '@mdip/cipher/node';

let keymaster

async function runTest() {
    const expires = new Date();
    expires.setMinutes(expires.getMinutes() + 1);
    const testOptions = { registry: 'hyperswarm', validUntil: expires.toISOString() };

    const alice = await keymaster.createId('Alice', testOptions);
    console.log(`alice: ${alice}`);

    const asset = await keymaster.createAsset({ version: 1 }, testOptions);
    const doc1 = await keymaster.resolveDID(asset);
    console.log(JSON.stringify(doc1, null, 4));

    assert.equal(await keymaster.updateAsset(asset, { version: 2 }), true);
    let doc2 = await keymaster.resolveDID(asset);
    console.log(JSON.stringify(doc2, null, 4));

    while (doc2.didDocumentMetadata.confirmed === false) {
        // wait for 1 second before checking again
        await new Promise(resolve => setTimeout(resolve, 1000));

        doc2 = await keymaster.resolveDID(asset);
        console.log(JSON.stringify(doc2, null, 4));
    }
    assert.equal(doc2.didDocumentMetadata.confirmed, true);
    assert.equal(doc2.didDocumentData.version, 2);
}

async function main() {
    const gatekeeper = new GatekeeperClient();
    await gatekeeper.connect({
        url: 'http://localhost:4224',
        waitUntilReady: true,
    });

    const wallet = new WalletJson();
    const cipher = new CipherNode();
    keymaster = new Keymaster({ gatekeeper, wallet, cipher, passphrase: 'passphrase' });

    const backup = await keymaster.loadWallet();
    await keymaster.newWallet(null, true);

    try {
        await runTest();
    }
    catch (error) {
        console.error(error);
        process.exitCode = 1;
    }

    assert.equal(await keymaster.saveWallet(backup), true);
    process.exit();
}

main();
