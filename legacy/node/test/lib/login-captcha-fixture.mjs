import { createHash } from 'node:crypto'

export function solve(puzzle) {
  for (let n = 0; n <= puzzle.maxnumber; n++)
    if (createHash('sha256').update(puzzle.salt + n).digest('hex') === puzzle.challenge) return n
  throw Error('Invalid test challenge')
}
