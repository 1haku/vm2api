import { solveChallenge } from 'altcha-lib'

self.onmessage = async ({ data }) => {
  try {
    const { challenge, salt, maxnumber } = data
    const solution = await solveChallenge(challenge, salt, 'SHA-256', maxnumber)
      .promise
    self.postMessage(solution?.number ?? null)
  } catch {
    self.postMessage(null)
  }
}
