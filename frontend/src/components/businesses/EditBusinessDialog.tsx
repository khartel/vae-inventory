import { useState } from "react"
import { Controller, useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { z } from "zod"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Loader2, Pencil } from "lucide-react"
import { toast } from "sonner"
import { useTranslation } from "react-i18next"
import * as businessService from "@/services/business.service"
import type { BusinessListItem } from "@/services/business.service"
import { countryNameToIso } from "@/lib/countries"
import { ApiError } from "@/lib/api-client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { PhoneInput, isValidPhoneNumber } from "@/components/ui/phone-input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { TimezoneSelect } from "@/components/businesses/TimezoneSelect"

// Validation for the edit-business form (same shape as create, minus country which isn't editable here).
const schema = z.object({
  name: z.string().trim().min(1, "Business name is required"),
  phone: z.string().refine(isValidPhoneNumber, "Enter a valid phone number"),
  email: z.string().email("Invalid email address").optional().or(z.literal("")),
  location: z.string().trim().min(1, "Location is required"),
  timezone: z.string().min(1, "Time zone is required"),
})

type FormValues = z.infer<typeof schema>

/**
 * Dialog (opened via a small pencil icon button) for editing an existing business's
 * name, phone, email, and location.
 *
 * Props:
 * - business: the business being edited; its fields seed the form via RHF's `values`
 *   option, so the form stays in sync if `business` changes while mounted.
 *
 * On success, invalidates both the businesses list and this specific business's query
 * so any screens showing its details refresh.
 */
export function EditBusinessDialog({ business }: { business: BusinessListItem }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const queryClient = useQueryClient()

  const {
    register,
    control,
    handleSubmit,
    watch,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(schema),
    values: {
      name: business.name,
      phone: business.phone,
      email: business.email ?? "",
      location: business.location,
      timezone: business.timezone,
    },
  })

  const updateMutation = useMutation({
    mutationFn: (values: FormValues) => businessService.updateBusiness(business.id, values),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["businesses"] })
      queryClient.invalidateQueries({ queryKey: ["business", business.id] })
      // The session's businesses carry the time zone that reports use.
      queryClient.invalidateQueries({ queryKey: ["auth", "me"] })
      toast.success(t("Business updated"))
      setOpen(false)
    },
    onError: (error) => {
      toast.error(error instanceof ApiError ? error.message : t("Could not update business"))
    },
  })

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="icon-sm" aria-label={t("Edit business")}>
          <Pencil className="size-3.5" />
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Edit business")}</DialogTitle>
          <DialogDescription>{t("Update {{name}}'s details.", { name: business.name })}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit((values) => updateMutation.mutate(values))} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={`edit-biz-name-${business.id}`}>{t("Business name")}</Label>
            <Input id={`edit-biz-name-${business.id}`} {...register("name")} />
            {errors.name?.message && <p className="text-xs text-destructive">{t(errors.name.message)}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`edit-biz-phone-${business.id}`}>{t("Phone number")}</Label>
            <Controller
              name="phone"
              control={control}
              render={({ field }) => (
                <PhoneInput
                  id={`edit-biz-phone-${business.id}`}
                  value={field.value}
                  onChange={field.onChange}
                  defaultCountry={countryNameToIso(business.country)}
                  aria-invalid={!!errors.phone}
                />
              )}
            />
            {errors.phone?.message && <p className="text-xs text-destructive">{t(errors.phone.message)}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`edit-biz-email-${business.id}`}>{t("Email (optional)")}</Label>
            <Input id={`edit-biz-email-${business.id}`} type="email" {...register("email")} />
            {errors.email?.message && <p className="text-xs text-destructive">{t(errors.email.message)}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`edit-biz-location-${business.id}`}>{t("Location")}</Label>
            <Input id={`edit-biz-location-${business.id}`} {...register("location")} />
            {errors.location?.message && <p className="text-xs text-destructive">{t(errors.location.message)}</p>}
          </div>

          <TimezoneSelect
            id={`edit-biz-timezone-${business.id}`}
            value={watch("timezone")}
            onChange={(value) => setValue("timezone", value, { shouldValidate: true, shouldDirty: true })}
          />

          <DialogFooter>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting && <Loader2 className="size-4 animate-spin" />}
              {t("Save changes")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
