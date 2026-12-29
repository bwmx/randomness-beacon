// Writes the released TestNet beacon into README.md. Everything here is public and fixed per app, so releasing the same
// app again changes nothing.
import { readFileSync, writeFileSync } from 'node:fs'

const { APP_ID, VRF_PUBLIC_KEY, GITHUB_REPOSITORY } = process.env
if (!/^[1-9]\d*$/.test(APP_ID ?? '')) throw new Error('APP_ID must be an application ID')
if (!/^[A-Za-z0-9+/]{43}=?$/.test(VRF_PUBLIC_KEY ?? '')) throw new Error('VRF_PUBLIC_KEY must be a base64 32-byte key')

const readme = readFileSync('README.md', 'utf8')
const block = /(<!-- testnet:start.*-->\n)[\s\S]*(\n<!-- testnet:end -->)/
if (!block.test(readme)) throw new Error('README.md has no testnet:start and testnet:end markers')

const details = `
- **App ID:** [\`${APP_ID}\`](https://lora.algokit.io/testnet/application/${APP_ID})
- **VRF public key:** \`${VRF_PUBLIC_KEY}\`
- **ABI and TypeScript client:** [release \`testnet-app-${APP_ID}\`](https://github.com/${GITHUB_REPOSITORY}/releases/tag/testnet-app-${APP_ID})
`
writeFileSync(
  'README.md',
  readme.replace(block, (_, start, end) => start + details + end),
)
