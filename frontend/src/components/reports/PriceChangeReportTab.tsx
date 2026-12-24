import { ReportToolbar, ReportDateField, ReportMetric, ReportPanel } from "./ReportLayout"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import * as reportService from "@/services/report.service"
import type { PriceChangeTotals } from "@/services/report.service"
import { useAuth } from "@/context/AuthContext"
import { useActiveBusiness } from "@/hooks/useActiveBusiness"
import { formatDateTime, formatMoney } from "@/lib/format"
import { firstOfMonthIso, todayIso } from "@/lib/business-date"
import { downloadCsv } from "@/lib/csv"
import { downloadPdfReport } from "@/lib/pdf"
import { EmptyState } from "@/components/EmptyState"
import { ErrorState } from "@/components/ErrorState"
import { DownloadMenu } from "@/components/reports/DownloadMenu"
import { TransactionDetailSheet } from "@/components/transactions/TransactionDetailSheet"
import { Skeleton } from "@/components/ui/skeleton"
import { Info, Tag, TrendingDown, TrendingUp, Users } from "lucide-react"
import { useTranslation } from "react-i18next"

const EXPORT_HEAD = ["Date", "Product", "Quantity", "Employee", "Customer", "Set price", "Charged price", "Difference", "Below cost by", "Receipt"]

/**
 * Reports tab listing sale lines charged above or below the product's set price
 * over a custom date range (defaults to month-to-date), with totals per employee.
 * Discounts count as price changes. Each line opens the real receipt via
 * `TransactionDetailSheet`; the receipt itself never mentions the change, since
 * customers see it. Includes a CSV/PDF download menu.
 */
export function PriceChangeReportTab() {
  const { t } = useTranslation()
  const { activeBusinessId } = useAuth()
  const activeBusiness = useActiveBusiness()
  const currency = activeBusiness?.currency ?? "USD"
  const timeZone = activeBusiness?.timezone
  const [startDate, setStartDate] = useState(() => firstOfMonthIso(timeZone))
  const [endDate, setEndDate] = useState(() => todayIso(timeZone))
  const [selectedTransactionId, setSelectedTransactionId] = useState<string | null>(null)

  const invalidRange = !startDate || !endDate || startDate > endDate

  const query = useQuery({
    queryKey: ["report-price-changes", activeBusinessId, startDate, endDate],
    queryFn: () => reportService.getPriceChangeReport(activeBusinessId!, startDate, endDate),
    enabled: !!activeBusinessId && !invalidRange,
  })

  const belowText = ({ belowCount }: PriceChangeTotals) =>
    belowCount === 1 ? t("1 item sold below") : t("{{count}} items sold below", { count: belowCount })
  const aboveText = ({ aboveCount }: PriceChangeTotals) =>
    aboveCount === 1 ? t("1 item sold above") : t("{{count}} items sold above", { count: aboveCount })

  const downloadAsCsv = () => {
    if (!query.data) return
    const report = query.data
    downloadCsv(`price-changes-${report.startDate}-to-${report.endDate}.csv`, [
      ["Price changes", `${report.startDate} to ${report.endDate}`],
      ["Currency", currency],
      ["Sold below set price", report.summary.belowAmount],
      ["Sold above set price", report.summary.aboveAmount],
      [],
      EXPORT_HEAD,
      ...report.changes.map((change) => [
        formatDateTime(change.createdAt),
        change.product.name,
        `${change.quantity} ${change.unit}`,
        change.employee.fullName,
        change.customerName,
        change.setPrice,
        change.chargedPrice,
        change.difference,
        change.costLoss || "",
        change.transactionId.slice(0, 8).toUpperCase(),
      ]),
    ])
  }

  const downloadAsPdf = () => {
    if (!query.data) return
    const report = query.data
    // Plain amounts with the currency named once, so large ones fit the lines table.
    const amount = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    downloadPdfReport(`price-changes-${report.startDate}-to-${report.endDate}.pdf`, {
      businessName: activeBusiness?.name ?? "",
      businessLocation: activeBusiness?.location,
      title: "PRICE CHANGES",
      dateLine: `${report.startDate} to ${report.endDate} (amounts in ${currency})`,
      sections: [
        {
          heading: "By employee",
          head: ["Employee", "Items below", "Amount below", "Items above", "Amount above"],
          body: report.byEmployee.map((row) => [
            row.employee.fullName,
            row.belowCount,
            amount(row.belowAmount),
            row.aboveCount,
            amount(row.aboveAmount),
          ]),
        },
        {
          heading: "All price changes",
          head: ["Date", "Item", "Employee", "Set price", "Charged", "Difference", "Receipt"],
          body: report.changes.map((change) => [
            formatDateTime(change.createdAt),
            `${change.product.name} x ${change.quantity} ${change.unit}${change.costLoss > 0 ? ` (below cost by ${amount(change.costLoss)})` : ""}`,
            change.employee.fullName,
            amount(change.setPrice),
            amount(change.chargedPrice),
            amount(change.difference),
            change.transactionId.slice(0, 8).toUpperCase(),
          ]),
        },
      ],
      footerNote: "Generated by VAE Inventory",
    })
  }

  const dateControls = <ReportToolbar title="Price changes" actions={<DownloadMenu disabled={!query.data || invalidRange} groups={[{ items: [{ label: "CSV", onClick: downloadAsCsv }, { label: "PDF", onClick: downloadAsPdf }] }]} />}><ReportDateField label="From" value={startDate} onChange={setStartDate} /><ReportDateField label="To" value={endDate} onChange={setEndDate} /></ReportToolbar>
  if (invalidRange) return <div className="report-view">{dateControls}<p className="report-date-error" role="status">{t("Select a valid date range.")}</p></div>

  const explanation = <p className="report-notice"><Info size={16} aria-hidden="true" />{t("Sales where the price charged was different from the product's set price, including discounts. Sales made before this report was added are not included.")}</p>

  if (query.isLoading) {
    return (
      <div className="report-view">
        {dateControls}
        <Skeleton className="h-64 rounded-xl" />
      </div>
    )
  }
  if (query.isError) {
    return (
      <div className="report-view">
        {dateControls}
        <ErrorState onRetry={() => query.refetch()} />
      </div>
    )
  }
  const report = query.data
  if (!report) return null

  if (report.changes.length === 0) {
    return (
      <div className="report-view">
        {dateControls}
        {explanation}
        <EmptyState icon={<Tag className="size-6" />} title="No price changes" description="Every sale in this period used the set price." />
      </div>
    )
  }

  return (
    <div className="report-view">
      {dateControls}
      {explanation}
      <div className="report-metrics report-price-metrics">
        <ReportMetric label="Sold below set price" value={formatMoney(report.summary.belowAmount, currency)} note={belowText(report.summary)} icon={TrendingDown} />
        <ReportMetric label="Sold above set price" value={formatMoney(report.summary.aboveAmount, currency)} note={aboveText(report.summary)} icon={TrendingUp} />
      </div>
      <div className="report-columns">
        <ReportPanel title="By employee" description="Difference from set prices" icon={Users}>
          <ul className="report-products-list">
            {report.byEmployee.map((row) => (
              <li key={row.employee.id}>
                <div><p className="font-medium">{row.employee.fullName}</p></div>
                <span className="text-right">
                  {row.belowCount > 0 && (
                    <span className="block">
                      <span className="block font-medium">{t("{{amount}} below", { amount: formatMoney(row.belowAmount, currency) })}</span>
                      <span className="block text-xs text-muted-foreground">{belowText(row)}</span>
                    </span>
                  )}
                  {row.aboveCount > 0 && (
                    <span className="block">
                      <span className="block font-medium">{t("{{amount}} above", { amount: formatMoney(row.aboveAmount, currency) })}</span>
                      <span className="block text-xs text-muted-foreground">{aboveText(row)}</span>
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </ReportPanel>
        <ReportPanel title="All price changes" description="Open an item to see the full sale." icon={Tag}>
          <ul className="report-price-list">
            {report.changes.map((change) => (
              <li key={change.id}>
                <button type="button" onClick={() => setSelectedTransactionId(change.transactionId)}>
                  <span>
                    <span className="block font-medium">{change.product.name} × {change.quantity} {change.unit}</span>
                    <span className="block">{t("Set price {{setPrice}}, charged {{chargedPrice}} per {{unit}}", { setPrice: formatMoney(change.setPrice, currency), chargedPrice: formatMoney(change.chargedPrice, currency), unit: change.unit })}</span>
                    {change.costLoss > 0 && <span className="block font-medium text-destructive">{t("Below cost price: lost {{amount}}", { amount: formatMoney(change.costLoss, currency) })}</span>}
                    <span className="block text-muted-foreground">{change.employee.fullName} · {formatDateTime(change.createdAt)}</span>
                  </span>
                  <span className="font-medium">
                    {t(change.difference < 0 ? "{{amount}} below" : "{{amount}} above", { amount: formatMoney(Math.abs(change.difference), currency) })}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </ReportPanel>
      </div>

      {activeBusinessId && (
        <TransactionDetailSheet
          businessId={activeBusinessId}
          transactionId={selectedTransactionId}
          onOpenChange={(open) => !open && setSelectedTransactionId(null)}
        />
      )}
    </div>
  )
}
