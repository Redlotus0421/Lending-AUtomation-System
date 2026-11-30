// Publishes the built Android release so installed apps are offered the update.
//
//   cd android && ./gradlew assembleRelease && cd ..
//   npm run android:publish -- [--min <versionCode>] [--keep-old]
//
// * copies android/app/build/outputs/apk/release/app-release.apk to public/downloads/LendFlow-v<versionName>.apk
// * writes public/downloads/latest.json (versionCode, versionName, url, sha256, size, minVersionCode, notes)
//   — every installed app reads it when opened and offers the in-app update
// * points the sign-in page download link (ANDROID_APP in src/features/auth/AuthPages.tsx) at the new APK
// * removes older LendFlow-v*.apk files from public/downloads unless --keep-old
// Release notes come from android/RELEASE_NOTES.md (the section under "## <versionName>").
// Then commit and deploy the web app: the update goes live when the site is deployed.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }

const gradle = readFileSync(path.join(root, 'android/app/build.gradle.kts'), 'utf8')
const versionCode = Number(gradle.match(/versionCode\s*=\s*(\d+)/)?.[1])
const versionName = gradle.match(/versionName\s*=\s*"([^"]+)"/)?.[1]
if (!versionCode || !versionName) throw new Error('versionCode / versionName not found in android/app/build.gradle.kts')

const apk = path.join(root, 'android/app/build/outputs/apk/release/app-release.apk')
if (!existsSync(apk)) throw new Error('Build the release APK first: cd android && ./gradlew assembleRelease')
const meta = JSON.parse(readFileSync(path.join(root, 'android/app/build/outputs/apk/release/output-metadata.json'), 'utf8'))
const built = meta.elements?.[0]
if (built?.versionCode !== versionCode) {
  throw new Error(`The release APK is version ${built?.versionCode} but build.gradle.kts says ${versionCode}. Rebuild it.`)
}

const latestPath = path.join(root, 'public/downloads/latest.json')
const previous = existsSync(latestPath) ? JSON.parse(readFileSync(latestPath, 'utf8')) : null
if (previous && previous.versionCode >= versionCode && previous.versionName !== versionName) {
  throw new Error(`latest.json already publishes versionCode ${previous.versionCode}; bump versionCode in build.gradle.kts`)
}

const file = `LendFlow-v${versionName}.apk`
const dest = path.join(root, 'public/downloads', file)
copyFileSync(apk, dest)
const bytes = readFileSync(dest)
const sha256 = createHash('sha256').update(bytes).digest('hex')

const notesFile = path.join(root, 'android/RELEASE_NOTES.md')
let notes = null
if (existsSync(notesFile)) {
  const md = readFileSync(notesFile, 'utf8')
  const m = md.split(/^## /m).find((s) => s.startsWith(versionName))
  notes = m ? m.slice(m.indexOf('\n') + 1).trim() : null
}
const minVersionCode = Number(arg('--min') ?? previous?.minVersionCode ?? 1)
if (minVersionCode > versionCode) throw new Error('--min cannot be higher than the new versionCode')

const latest = {
  versionCode, versionName, url: `/downloads/${file}`, sha256, size: statSync(dest).size,
  minVersionCode, notes, publishedAt: new Date().toISOString(),
}
writeFileSync(latestPath, JSON.stringify(latest, null, 2) + '\n')

const authPath = path.join(root, 'src/features/auth/AuthPages.tsx')
const auth = readFileSync(authPath, 'utf8')
const updated = auth.replace(/export const ANDROID_APP = \{[^}]*\}/,
  `export const ANDROID_APP = { version: '${versionName}', href: '/downloads/${file}', file: '${file}', minAndroid: '8.0' }`)
if (updated === auth && !auth.includes(`/downloads/${file}`)) throw new Error('ANDROID_APP not found in AuthPages.tsx')
writeFileSync(authPath, updated)

const removed = []
if (!args.includes('--keep-old')) {
  for (const f of readdirSync(path.join(root, 'public/downloads'))) {
    if (/^LendFlow-v.+\.apk$/.test(f) && f !== file) { unlinkSync(path.join(root, 'public/downloads', f)); removed.push(f) }
  }
}

// Old download links keep working: every earlier APK URL, and the stable /downloads/LendFlow.apk,
// redirect to the new file (otherwise the site would serve a missing APK as a 404).
const vercelPath = path.join(root, 'vercel.json')
const vercel = JSON.parse(readFileSync(vercelPath, 'utf8'))
const isApkRedirect = (r) => /^\/downloads\/LendFlow(-v[^/]+)?\.apk$/.test(r.source)
const sources = new Set(['/downloads/LendFlow.apk'])
for (const r of vercel.redirects ?? []) if (isApkRedirect(r)) sources.add(r.source)
for (const f of removed) sources.add(`/downloads/${f}`)
if (previous?.url) sources.add(previous.url)
sources.delete(`/downloads/${file}`)
vercel.redirects = [
  ...(vercel.redirects ?? []).filter((r) => !isApkRedirect(r)),
  ...[...sources].sort().map((source) => ({ source, destination: `/downloads/${file}`, permanent: false })),
]
writeFileSync(vercelPath, JSON.stringify(vercel, null, 2) + '\n')

console.log(`Published LendFlow ${versionName} (versionCode ${versionCode}, ${(latest.size / 1048576).toFixed(1)} MB)`)
console.log(`  public/downloads/${file}\n  public/downloads/latest.json  sha256 ${sha256}\n  minVersionCode ${minVersionCode}`)
console.log('Commit and deploy the web app to make the update available.')
