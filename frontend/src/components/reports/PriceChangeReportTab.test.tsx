import { beforeEach, expect, test, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as reports from "@/services/report.service"
import { downloadCsv } from "@/lib/csv"
import { downloadPdfReport } from "@/lib/pdf"
import { formatMoney } from "@/lib/format"
import { PriceChangeReportTab } from "./PriceChangeReportTab"

vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ activeBusinessId: "business-a" }) }))
vi.mock("@/hooks/useActiveBusiness", () => ({ useActiveBusiness: () => ({ id: "business-a", name: "Test store", currency: "GHS", timezone: "Africa/Accra" }) }))
vi.mock("@/services/report.service")
vi.mock("@/lib/csv")
vi.mock("@/lib/pdf")
vi.mock("@/components/transactions/TransactionDetailSheet", () => ({
  TransactionDetailSheet: ({ transactionId }: { transactionId: string | null }) => transactionId ? <div role="dialog" aria-label="Receipt">{transactionId}</div> : null,
}))

const employee = { id: "staff-a", fullName: "Ama Mensah", username: "ama" }
const totals = { belowCount: 1, belowAmount: 200, aboveCount: 2, aboveAmount: 50 }
const change = { transactionId: "sale-below-123", createdAt: "2026-12-13T10:15:00Z", customerName: "Kofi", employee, product: { id: "rice", name: "Rice", unit: "bag" } }
const report: reports.PriceChangeReport = {
  startDate: "2026-12-01",
  endDate: "2026-12-23",
  summary: totals,
  byEmployee: [{ employee, ...totals }],
  changes: [
    { ...change, id: "line-1", quantity: 2, unit: "dozen", setPrice: 1000, chargedPrice: 900, difference: -200, costLoss: 40 },
    { ...change, id: "line-2", transactionId: "sale-above-123", quantity: 1, unit: "bag", setPrice: 100, chargedPrice: 150, difference: 50, costLoss: 0 },
  ],
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(reports.getPriceChangeReport).mockResolvedValue(report)
})

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><PriceChangeReportTab /></QueryClientProvider>)
}

test("shows totals and lines in words, and opens the right receipt", async () => {
  const user = userEvent.setup()
  show()
  const below = (await screen.findByText("Sold below set price")).closest(".report-metric")!
  expect(below).toHaveTextContent(formatMoney(200, "GHS"))
  expect(below).toHaveTextContent("1 item sold below")
  expect(screen.getByText("Sold above set price").closest(".report-metric")).toHaveTextContent("2 items sold above")
  const row = screen.getByRole("button", { name: /Rice × 2 dozen/ })
  expect(row).toHaveTextContent(`Set price ${formatMoney(1000, "GHS")}, charged ${formatMoney(900, "GHS")} per dozen`)
  expect(row).toHaveTextContent(`${formatMoney(200, "GHS")} below`)
  expect(row).toHaveTextContent("Ama Mensah")
  expect(row).toHaveTextContent(`Below cost price: lost ${formatMoney(40, "GHS")}`)
  expect(screen.getByRole("button", { name: /Rice × 1 bag/ })).not.toHaveTextContent("Below cost")
  expect(screen.getByRole("button", { name: /Rice × 1 bag/ })).toHaveTextContent(`${formatMoney(50, "GHS")} above`)
  await user.click(row)
  expect(screen.getByRole("dialog", { name: "Receipt" })).toHaveTextContent("sale-below-123")
})

test("exports every line to CSV and PDF", async () => {
  const user = userEvent.setup()
  show()
  await screen.findByText("Sold below set price")
  await user.click(screen.getByRole("button", { name: "Download" }))
  await user.click(screen.getByRole("menuitem", { name: "CSV" }))
  expect(downloadCsv).toHaveBeenCalledWith("price-changes-2026-12-01-to-2026-12-23.csv", expect.arrayContaining([
    ["Currency", "GHS"],
    expect.arrayContaining(["Rice", "2 dozen", "Ama Mensah", 1000, 900, -200, 40, "SALE-BEL"]),
  ]))
  await user.click(screen.getByRole("button", { name: "Download" }))
  await user.click(screen.getByRole("menuitem", { name: "PDF" }))
  expect(downloadPdfReport).toHaveBeenCalledWith("price-changes-2026-12-01-to-2026-12-23.pdf", expect.objectContaining({ title: "PRICE CHANGES" }))
})

test("says so when every sale used the set price", async () => {
  vi.mocked(reports.getPriceChangeReport).mockResolvedValue({ ...report, byEmployee: [], changes: [], summary: { belowCount: 0, belowAmount: 0, aboveCount: 0, aboveAmount: 0 } })
  show()
  expect(await screen.findByText("No price changes")).toBeInTheDocument()
  expect(screen.queryByText("Sold below set price")).not.toBeInTheDocument()
})

test("offers a retry after an error and refuses a reversed date range", async () => {
  vi.mocked(reports.getPriceChangeReport).mockRejectedValueOnce(new Error("offline"))
  const user = userEvent.setup()
  show()
  await user.click(await screen.findByRole("button", { name: /try again|retry/i }))
  expect(await screen.findByText("Sold below set price")).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText("To"), { target: { value: "1999-11-13" } })
  expect(screen.getByRole("status")).toHaveTextContent("Select a valid date range.")
  await waitFor(() => expect(screen.getByRole("button", { name: "Download" })).toBeDisabled())
  expect(reports.getPriceChangeReport).toHaveBeenCalledTimes(2)
})
