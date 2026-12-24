import { beforeEach, describe, expect, test, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { toast } from "sonner"
import * as transactionService from "@/services/transaction.service"
import type { ReturnRecord, Transaction } from "@/services/transaction.service"
import { formatMoney } from "@/lib/format"
import { ReturnDialog } from "./ReturnDialog"

vi.mock("@/services/transaction.service")
vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}))

function makeTransaction(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: "tx-1",
    businessId: "biz-1",
    warehouseId: "wh-1",
    customerId: "cust-1",
    paymentMethod: "CREDIT",
    totalAmount: 100,
    customerName: "Ama Mensah",
    notes: null,
    paidAt: null,
    createdAt: "2026-11-12T10:00:00Z",
    items: [
      {
        id: "item-1",
        quantitySold: 2,
        unitPrice: 50,
        subtotal: 100,
        discountPercent: null,
        unitLabel: null,
        unitQuantity: null,
        product: { id: "prod-1", name: "Rice", unit: "bag" },
      },
    ],
    payments: [],
    returns: [],
    amountPaid: 40,
    balanceDue: 60,
    amountTendered: null,
    changeGiven: null,
    performedBy: { id: "user-1", fullName: "Jane", username: "jane", role: "ADMIN" },
    warehouse: { id: "wh-1", name: "Main", isPrimary: true },
    ...overrides,
  }
}

function makeReturn(overrides: Partial<ReturnRecord> = {}): ReturnRecord {
  return {
    id: "ret-1",
    refundMethod: "CASH",
    refundAmount: 40,
    cashRefundAmount: 0,
    reason: null,
    createdAt: "2026-11-13T10:00:00Z",
    processedBy: { id: "user-1", fullName: "Jane", username: "jane" },
    items: [],
    ...overrides,
  }
}

function setup(transaction: Transaction, open = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const onOpenChange = vi.fn()
  const view = render(
    <QueryClientProvider client={client}>
      <ReturnDialog
        businessId="biz-1"
        transaction={transaction}
        open={open}
        onOpenChange={onOpenChange}
        currency="USD"
      />
    </QueryClientProvider>
  )
  return { ...view, client, onOpenChange }
}

beforeEach(() => {
  vi.clearAllMocks()
  HTMLElement.prototype.scrollIntoView = vi.fn()
  HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false)
  HTMLElement.prototype.setPointerCapture = vi.fn()
  HTMLElement.prototype.releasePointerCapture = vi.fn()
})

describe("ReturnDialog", () => {
  test("defaults to CREDIT_BALANCE when balanceDue > 0 and offers CASH when netPaid > 0", async () => {
    setup(makeTransaction({ amountPaid: 40, balanceDue: 60, returns: [] }))

    const methodSelect = screen.getByRole("combobox", { name: "Refund method" })
    expect(methodSelect).toHaveTextContent("Reduce credit balance")

    fireEvent.keyDown(methodSelect, { key: "Enter" })
    expect(await screen.findByRole("option", { name: "Reduce credit balance" })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: "Cash / transfer refund" })).toBeInTheDocument()
  })

  test("hides CASH option on a credit sale when prior cash returns exhausted netPaid", async () => {
    setup(
      makeTransaction({
        id: "tx-2",
        amountPaid: 40,
        balanceDue: 60,
        returns: [makeReturn({ refundMethod: "CASH", refundAmount: 40 })],
      })
    )

    const methodSelect = screen.getByRole("combobox", { name: "Refund method" })
    expect(methodSelect).toHaveTextContent("Reduce credit balance")
    fireEvent.keyDown(methodSelect, { key: "Enter" })
    expect(await screen.findByRole("option", { name: "Reduce credit balance" })).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: "Cash / transfer refund" })).not.toBeInTheDocument()
  })

  test("counts cashRefundAmount on prior CREDIT_BALANCE returns toward cashRefunded", async () => {
    setup(
      makeTransaction({
        id: "tx-3",
        amountPaid: 50,
        balanceDue: 20,
        returns: [
          makeReturn({
            refundMethod: "CREDIT_BALANCE",
            refundAmount: 70,
            cashRefundAmount: 50,
          }),
        ],
      })
    )

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Refund method" }), { key: "Enter" })
    expect(await screen.findByRole("option", { name: "Reduce credit balance" })).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: "Cash / transfer refund" })).not.toBeInTheDocument()
  })

  test("treats missing cashRefundAmount on prior CREDIT_BALANCE returns as 0", async () => {
    setup(
      makeTransaction({
        id: "tx-4",
        amountPaid: 50,
        balanceDue: 20,
        returns: [
          makeReturn({
            refundMethod: "CREDIT_BALANCE",
            refundAmount: 30,
            cashRefundAmount: undefined as unknown as number,
          }),
        ],
      })
    )

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Refund method" }), { key: "Enter" })
    expect(await screen.findByRole("option", { name: "Cash / transfer refund" })).toBeInTheDocument()
  })

  test("blocks CASH return with an inline message when refund total exceeds netPaid", async () => {
    setup(makeTransaction({ amountPaid: 40, balanceDue: 60 }))

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Refund method" }), { key: "Enter" })
    fireEvent.click(await screen.findByRole("option", { name: "Cash / transfer refund" }))

    fireEvent.change(screen.getByRole("spinbutton", { name: "Quantity to return for Rice" }), {
      target: { value: "1" },
    })

    expect(screen.getByRole("alert")).toHaveTextContent(
      `Cash refund cannot exceed ${formatMoney(40, "USD")} net paid on this sale.`
    )
    expect(screen.getByRole("button", { name: "Record return" })).toBeDisabled()
    expect(transactionService.createReturn).not.toHaveBeenCalled()

    fireEvent.change(screen.getByRole("spinbutton", { name: "Quantity to return for Rice" }), {
      target: { value: "0.5" },
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Record return" })).toBeEnabled()
  })

  test("shows credit/cash split when CREDIT_BALANCE return exceeds balanceDue and invalidates affected queries on submit", async () => {
    const tx = makeTransaction({ amountPaid: 40, balanceDue: 60 })
    vi.mocked(transactionService.createReturn).mockResolvedValue(tx)
    const { client, onOpenChange } = setup(tx)
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    fireEvent.change(screen.getByRole("spinbutton", { name: "Quantity to return for Rice" }), {
      target: { value: "2" },
    })

    expect(
      screen.getByText(`${formatMoney(60, "USD")} off the balance, ${formatMoney(40, "USD")} back in cash`)
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Record return" }))

    await waitFor(() =>
      expect(transactionService.createReturn).toHaveBeenCalledWith("biz-1", "tx-1", {
        items: [{ transactionItemId: "item-1", quantityReturned: 2 }],
        refundMethod: "CREDIT_BALANCE",
        reason: undefined,
      })
    )
    expect(toast.success).toHaveBeenCalledWith("Return recorded")
    expect(onOpenChange).toHaveBeenCalledWith(false)

    for (const key of [
      ["transaction", "biz-1", "tx-1"],
      ["transactions", "biz-1"],
      ["customers", "biz-1"],
      ["customer", "biz-1"],
      ["warehouses", "biz-1"],
      ["warehouse", "biz-1"],
      ["stock", "biz-1"],
      ["products", "biz-1"],
      ["stock-movements", "biz-1"],
      ["report-stock-alerts", "biz-1"],
    ]) {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: key })
    }
  })

  test("resets refund method to CASH for non-credit sales and CREDIT_BALANCE when reopened for a credit sale", () => {
    const cashTx = makeTransaction({ id: "cash-1", paymentMethod: "CASH", amountPaid: 100, balanceDue: 0 })
    const { rerender, client, onOpenChange } = setup(cashTx, true)
    expect(screen.getByRole("combobox", { name: "Refund method" })).toHaveTextContent("Cash / transfer refund")

    const creditTx = makeTransaction({ id: "credit-1", paymentMethod: "CREDIT", amountPaid: 20, balanceDue: 80 })
    rerender(
      <QueryClientProvider client={client}>
        <ReturnDialog
          businessId="biz-1"
          transaction={creditTx}
          open={true}
          onOpenChange={onOpenChange}
          currency="USD"
        />
      </QueryClientProvider>
    )
    expect(screen.getByRole("combobox", { name: "Refund method" })).toHaveTextContent("Reduce credit balance")
  })
})
