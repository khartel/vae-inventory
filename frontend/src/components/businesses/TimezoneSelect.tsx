import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { timeZoneOptions } from "@/lib/business-date"

/**
 * Labelled IANA time-zone picker shared by the create/edit business dialogs.
 * The business time zone decides which calendar day "today" is in reports.
 */
export function TimezoneSelect({
  id,
  value,
  onChange,
}: {
  id: string
  value: string
  onChange: (value: string) => void
}) {
  const { t } = useTranslation()
  const options = useMemo(() => timeZoneOptions(value), [value])

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t("Time zone")}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id} aria-label={t("Time zone")} className="w-full">
          <SelectValue placeholder={t("Select a time zone")} />
        </SelectTrigger>
        <SelectContent className="max-h-72">
          {options.map((zone) => (
            <SelectItem key={zone} value={zone}>
              {zone}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">{t("Decides which day 'today' is in reports.")}</p>
    </div>
  )
}
