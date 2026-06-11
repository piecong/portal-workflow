import fs from 'node:fs'
import path from 'node:path'

const REPO = 'opensourceways/portal-workflow'
const ENV_PATH = path.resolve(import.meta.dirname, '..', '.env')
const CONFIG_PATH = path.resolve(import.meta.dirname, 'one-shot-config.json')

function loadEnv() {
  const raw = fs.readFileSync(ENV_PATH, 'utf8')
  const map = {}
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*(\w+)\s*=\s*(.+?)\s*$/)
    if (m) map[m[1]] = m[2]
  }
  if (!map.GITHUB_ADMIN_TOKEN) {
    console.error('GITHUB_TOKEN not found in .env')
    process.exit(1)
  }
  return map.GITHUB_ADMIN_TOKEN
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return { forceOneShot: [] }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
}

async function githubFetch(url, token) {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.v3+json',
    },
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`GitHub API ${res.status}: ${body.slice(0, 200)}`)
  }
  const data = await res.json()
  const link = res.headers.get('link')
  let next = null
  if (link) {
    const m = link.match(/<([^>]+)>;\s*rel="next"/)
    if (m) next = m[1]
  }
  return { data, next }
}

async function fetchAllClosedIssues(token) {
  let url = `https://api.github.com/repos/${REPO}/issues?state=closed&per_page=100`
  const issues = []
  while (url) {
    const { data, next } = await githubFetch(url, token)
    const onlyIssues = data.filter(i => !i.pull_request)
    issues.push(...onlyIssues)
    url = next
  }
  return issues
}

async function fetchIssueComments(issueNumber, token) {
  let url = `https://api.github.com/repos/${REPO}/issues/${issueNumber}/comments?per_page=100`
  const comments = []
  while (url) {
    const { data, next } = await githubFetch(url, token)
    comments.push(...data)
    url = next
  }
  return comments
}

function findRetryCommands(comments) {
  const retries = []
  for (const c of comments) {
    const lines = c.body?.split('\n') || []
    for (const line of lines) {
      const trimmed = line.trim()
      if (/^\/retry\b/.test(trimmed)) {
        retries.push({ command: trimmed, author: c.user?.login, url: c.html_url })
      }
    }
  }
  return retries
}

async function main() {
  const token = loadEnv()
  const config = loadConfig()
  const forceSet = new Set(config.forceOneShot || [])

  console.log(`Fetching closed issues from ${REPO}...`)
  const issues = await fetchAllClosedIssues(token)
  console.log(`\n=== Closed Issues: ${issues.length} ===\n`)

  let oneShotCount = 0
  let retryCount = 0
  const details = []

  for (const issue of issues) {
    const retries = await fetchIssueComments(issue.number, token)
    const retryCmds = findRetryCommands(retries)
    const forced = forceSet.has(issue.number)
    const isOneShot = retryCmds.length === 0 || forced

    if (isOneShot) {
      oneShotCount++
      if (forced && retryCmds.length > 0) {
        details.push({
          number: issue.number,
          title: issue.title,
          oneShot: true,
          forced: true,
          retryCommands: retryCmds,
        })
      }
    } else {
      retryCount++
      details.push({
        number: issue.number,
        title: issue.title,
        oneShot: false,
        forced: false,
        retryCommands: retryCmds,
      })
    }
  }

  console.log(`One-shot resolved: ${oneShotCount} (${forceSet.size > 0 ? `includes ${forceSet.size} forced` : 'no forced'})`)
  console.log(`Needed retries:    ${retryCount}`)
  console.log(`One-shot rate:     ${issues.length > 0 ? ((oneShotCount / issues.length) * 100).toFixed(1) + '%' : 'N/A'}\n`)

  if (details.length > 0) {
    console.log('=== Non-one-shot / Forced details ===\n')
    for (const d of details) {
      const tag = d.forced ? '[FORCED one-shot]' : '[retry needed]'
      console.log(`#${d.number} ${tag} — ${d.title}`)
      if (d.retryCommands.length > 0) {
        for (const r of d.retryCommands) {
          console.log(`  ${r.command}  (by ${r.author})`)
        }
      }
      console.log()
    }
  }
}

main().catch(e => { console.error(e); process.exit(1) })