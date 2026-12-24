import { createFileRoute, redirect } from '@tanstack/react-router'
import { consoleEntry } from '@/config/nav'

export const Route = createFileRoute('/_authenticated/')({
  beforeLoad: () => {
    throw redirect({ to: consoleEntry() })
  },
})
