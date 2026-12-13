// Locale completeness check for the Russian fork of dsh-error-museum.
//
// Reads the inline DICT out of client.js (the dictionary object is a plain
// object literal, so it can be sliced out and evaluated without loading the
// browser bundle) and compares key sets between dictionaries, plus scans the
// Russian values for leftover CJK characters.
//
// Usage: node check-locales.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const file = path.join(here, 'client.js')
const src = fs.readFileSync(file, 'utf8')

const start = src.indexOf('const DICT = {')
if (start < 0) throw new Error('DICT not found in client.js')
const open = src.indexOf('{', start)
// Walk braces to the matching close, respecting quotes.
let depth = 0
let quote = null
let end = -1
for (let i = open; i < src.length; i += 1) {
  const ch = src[i]
  if (quote) {
    if (ch === '\\') i += 1
    else if (ch === quote) quote = null
    continue
  }
  if (ch === "'" || ch === '"' || ch === '`') quote = ch
  else if (ch === '{') depth += 1
  else if (ch === '}') {
    depth -= 1
    if (depth === 0) {
      end = i + 1
      break
    }
  }
}
if (end < 0) throw new Error('DICT closing brace not found')
const literal = src.slice(open, end)
const DICT = new Function(`return (${literal})`)()

const LANGS = Object.keys(DICT)
const keys = (lang) => new Set(Object.keys(DICT[lang]))
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/

let failed = false
const fail = (msg) => {
  failed = true
  console.log('FAIL', msg)
}

console.log(`dictionaries: ${LANGS.map((l) => `${l}=${keys(l).size}`).join(' · ')}`)
console.log(`reference (zh) key count: ${keys('zh').size}`)

for (const lang of LANGS) {
  if (lang === 'zh') continue
  const ref = keys('zh')
  const cur = keys(lang)
  const missing = [...ref].filter((k) => !cur.has(k))
  const extra = [...cur].filter((k) => !ref.has(k))
  console.log(`\n[${lang}] vs zh: same=${missing.length === 0 && extra.length === 0} missing=${missing.length} extra=${extra.length}`)
  if (missing.length) {
    fail(`${lang}: missing keys`)
    for (const k of missing) console.log(`  - ${k}`)
  }
  if (extra.length) {
    fail(`${lang}: extra keys`)
    for (const k of extra) console.log(`  + ${k}`)
  }
}

// Placeholders must match the reference so format() keeps working.
const holders = (s) => (String(s).match(/\{\w+\}/g) ?? []).sort().join(',')
const holderMismatch = []
for (const [key, value] of Object.entries(DICT.ru)) {
  const ref = DICT.zh[key]
  if (ref === undefined) continue
  if (holders(ref) !== holders(value)) holderMismatch.push({ key, ref, value })
}
console.log(`\n[ru] placeholder mismatches vs zh: ${holderMismatch.length}`)
for (const m of holderMismatch) console.log(`  ! ${m.key}: zh(${holders(m.ref)}) ru(${holders(m.value)})`)
if (holderMismatch.length) fail('ru: placeholder mismatch')

// C. no CJK left in the Russian dictionary
const cjk = Object.entries(DICT.ru).filter(([, v]) => CJK.test(String(v)))
console.log(`\n[ru] values containing CJK: ${cjk.length}`)
for (const [k, v] of cjk) console.log(`  CJK ${k} = ${v}`)
if (cjk.length) fail('ru: untranslated CJK left')

// Locale selection sanity: the same helper the client uses.
function pickLocale(id) {
  const tag = String(id ?? '').toLowerCase()
  if (tag.startsWith('ru')) return 'ru'
  if (tag.startsWith('en')) return 'en'
  return 'ru'
}
const cases = ['ru', 'ru-RU', 'en', 'en-US', 'zh', 'zh-CN', 'de', '', null]
console.log('\npickLocale:', cases.map((c) => `${JSON.stringify(c)}→${pickLocale(c)}`).join(' '))
const expected = ['ru', 'ru', 'en', 'en', 'ru', 'ru', 'ru', 'ru', 'ru']
const got = cases.map(pickLocale)
if (got.join() !== expected.join()) fail('pickLocale does not behave as designed')

console.log(`\nRESULT: ${failed ? 'FAIL' : 'OK'}`)
process.exit(failed ? 1 : 0)
