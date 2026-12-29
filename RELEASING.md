# Releasing to TestNet

Pushing or merging to `release` runs [`testnet.yml`](.github/workflows/testnet.yml):

1. **CI** runs every check on that commit.
2. **Plan** reports whether a new app is needed. It also runs on pull requests to `release`.
3. **Deploy** publishes the build CI tested, after approval if the environment requires it.
4. **Verify** compares the deployed app with the build.
5. **Record** creates the pre-release `testnet-app-<ID>` with the ABI and client, and commits the app ID and VRF public
   key to the [README](README.md#testnet) on `main`.

If the compiled contract changed, this creates a **new app ID**; the old app stays live. If not, nothing is deployed.
After a new app ID, [move the daemon and requester apps](daemon/README.md#moving-to-a-new-beacon). The workflow doesn't
run a daemon.

## First-time setup

1. Create a **TestNet-only** deployer account and fund it with about 5 ALGO. Each new app costs about 1.6 ALGO.
2. Run `pnpm run generate-keypair`. Back up the private key and give it only to the daemon.
3. Set `DEPLOYER_ADDRESS` and `VRF_KEYPAIR_PUBLIC_KEY` in [`deployments/testnet.env`](deployments/testnet.env).
4. Create the GitHub environment `contract-testnet`: limit it to the `release` branch, require a reviewer, and add the
   `DEPLOYER_MNEMONIC` secret there, not at repository level.
5. Merge to `main`, then create `release` from it. **Pushing `release` starts the first deployment.**
6. Protect `release`: require a pull request and the CI checks, and block force pushes. If you protect `main` too, let
   GitHub Actions push to it, or the README update will fail.

Then send a real request through a daemon. The workflow can't test delivery, because it doesn't have the VRF private key.

## When something fails

| Failure                                        | What to do                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| CI or the plan fails                           | Nothing was deployed. Fix it and push again.                                             |
| A step fails after the app was created         | Re-run the failed jobs. The same app is reused, and funded if it wasn't.                 |
| Verify fails                                   | Don't use the app ID. Fix the cause and release again.                                   |
| "release is now at ..."                        | A newer commit replaced this one. Let its run deploy.                                    |
| A release is stuck as pending                  | An older run is waiting for approval. Approve or reject it.                              |
| "Indexer does not list ...", "has not reached" | Indexer is behind. Re-run later.                                                         |
| A bad release is live                          | It can't be rolled back. Stay on the old app ID; reverting the code creates another app. |

## Good to know

- TestNet apps are immutable on purpose, as on MainNet: no key can change a deployed beacon's logic. The deployer can
  still pause it, transfer its roles, or delete it once no requests are pending.
- Each old app locks about 1.6 ALGO. Delete it once drained to get the ALGO back.
- Changing a creation setting needs a new `BEACON_APP_NAME`, because an existing app keeps its own settings.
