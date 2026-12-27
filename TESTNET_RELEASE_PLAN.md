# TestNet release runbook

Status: implemented 2026-12-27 and rehearsed on LocalNet. It has not run on GitHub or deployed to TestNet yet.

A push or merge to `release` runs this sequence:

1. **CI** ([`ci.yml`](.github/workflows/ci.yml)): lint, format, types, unit and LocalNet tests on that exact commit.
2. **Plan**: reports what would happen, using public data only. It fails if the settings don't match the existing app or
   the deployer can't afford a new one.
3. **Deploy** ([`testnet.yml`](.github/workflows/testnet.yml)): waits for approval if the environment requires it, then
   deploys the files CI tested. It refuses a commit that is no longer the head of `release`.
4. **Verify**: compares the deployed bytecode, creator, settings and funding with the build, and calls the app read-only.
5. **Record**: creates the pre-release `testnet-app-<ID>`, linking the app ID to its commit, ABI and client.

## First-time setup, in this order

1. Check the repository's visibility and GitHub plan. A private repository on GitHub Free has no environment secrets, and
   required reviewers need a public repository on Free, Pro and Team.
2. Create a **TestNet-only** deployer account and never reuse it on MainNet. Fund it with about 5 ALGO: each new app costs
   1.573 ALGO.
3. Generate the VRF keypair with `pnpm run generate-keypair`. Back up the private key and give it only to the daemon.
4. Set `DEPLOYER_ADDRESS` and `VRF_KEYPAIR_PUBLIC_KEY` in [`deployments/testnet.env`](deployments/testnet.env). If this
   deployer already has a beacon, use that beacon's key and limits, or set a new `BEACON_APP_NAME`.
5. Create the GitHub environment `contract-testnet`: restrict it to the `release` branch, add yourself as a required
   reviewer, and add the `DEPLOYER_MNEMONIC` secret. Delete any repository-level copy, and the old
   `VRF_KEYPAIR_PUBLIC_KEY` secret, which is no longer used.
6. Merge this to `main`.
7. Create `release` from `main`. **Pushing it triggers the first deployment.**
8. Protect `release`: require a pull request and the CI checks, and block force pushes and deletion.

After the first deployment, run the workflow by hand from `release` and expect "No change". Then send one real request
through a daemon and `ExampleCaller`: the workflow can't prove fulfilment, because it doesn't hold the VRF private key.

After every new app ID, follow [Moving to a new beacon](daemon/README.md#moving-to-a-new-beacon).

## When something fails

| Failure                                                        | What to do                                                                                                                 |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| CI or the plan fails                                           | Nothing was deployed. Fix it and push again.                                                                               |
| The app was created, then a step failed                        | Re-run the failed jobs. The same app is reused and any missing funding is topped up.                                       |
| Verify fails                                                   | Don't announce the app ID. Fix the cause and release again.                                                                |
| "release is now at ..."                                        | A newer commit replaced this one. Let its run deploy instead.                                                              |
| A newer release is stuck as pending                            | An older run is still waiting for approval. Approve or reject it.                                                          |
| "Indexer does not list app ..." or "has not reached round ..." | Indexer is behind. Re-run later.                                                                                           |
| A bad release is live                                          | It can't be rolled back. Keep requesters on the old app ID, which still works. Reverting the code creates another new app. |

## Why TestNet is immutable

Decided 2026-12-27. Option (a) was chosen.

|                    | (a) New app ID                                                                                                                   | (b) Update in place                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trust              | Nobody can change a deployed beacon's logic. The CI key can pause it, transfer roles, or delete it once no requests are pending. | The manager key, plus anyone who can merge to `release` or read the secret, can replace the verification logic. They could forge randomness or drain deposits. |
| Matches MainNet    | Identical bytes                                                                                                                  | One byte differs                                                                                                                                               |
| Integrators        | Must re-pin the app ID                                                                                                           | Keep the ID, but ABI changes still break them                                                                                                                  |
| Pending requests   | Finish on the old app                                                                                                            | Old boxes may be unreadable after a layout change                                                                                                              |
| New global key     | Works                                                                                                                            | Schema grows, so it still needs a new app                                                                                                                      |
| Renamed global key | Works                                                                                                                            | Update succeeds but the key is uninitialised, so methods can fail                                                                                              |

Recent commits changed the ABI, callback and box layout, so a stable ID would have saved little. The README also says not to update a live beacon underneath old requesters. Switching to (b) later would still cost one final new app ID.

## Risks

- **New IDs will be frequent.** Integrators must follow them; the plan on each PR to `release` gives warning.
- **Old apps lock ALGO**, about 1.57 each. Delete drained ones by hand; the funds return to the manager.
- **Dependencies still run next to the mnemonic** in the deploy step. The lockfile, skipped install scripts and TestNet-only key limit this but don't remove it.
- **One VRF key across old and new beacons** gives the same VRF output for the same round. If one beacon proves a round and the other doesn't, that output is public while the second beacon's requests can still be cancelled. Run both daemons until the old beacon drains, or use a new key. This is reasoned from the contract, not tested.
- **Algonode is a shared dependency.** An outage fails the deploy safely, and also fails the plan on PRs to `release`.
