import { beforeEach, describe, expect, test, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { AuthProvider } from "@/context/AuthContext"
import { ProtectedRoute } from "@/components/ProtectedRoute"
import * as authService from "@/services/auth.service"
import { ApiError } from "@/lib/api-client"
import type { AuthUser } from "@/types"

vi.mock("@/services/auth.service")

const mockUser: AuthUser = {
  id: "user-1",
  fullName: "Jane Owner",
  username: "jane_owner",
  phone: "+2348012345678",
  email: "jane@example.com",
  role: "SUPERADMIN",
  createdAt: "2026-11-12T00:00:00Z",
  businesses: [],
}

function renderProtected() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/dashboard"]}>
        <AuthProvider>
          <Routes>
            <Route path="/login" element={<div>Login Page</div>} />
            <Route element={<ProtectedRoute />}>
              <Route path="/dashboard" element={<div>Protected Content</div>} />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

describe("ProtectedRoute session handling", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test("does not redirect to /login on 429 from /auth/me and retries successfully", async () => {
    vi.mocked(authService.getMe)
      .mockRejectedValueOnce(new ApiError("Too many requests", 429))
      .mockResolvedValueOnce(mockUser)

    renderProtected()

    expect(await screen.findByText("Could not check your session")).toBeInTheDocument()
    expect(
      screen.getByText("We couldn't reach the server just now. You are not logged out. Please try again.")
    ).toBeInTheDocument()
    expect(screen.queryByText("Login Page")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(await screen.findByText("Protected Content")).toBeInTheDocument()
  })

  test("redirects to /login on 401 from /auth/me", async () => {
    vi.mocked(authService.getMe).mockRejectedValueOnce(new ApiError("Not authenticated", 401))

    renderProtected()

    expect(await screen.findByText("Login Page")).toBeInTheDocument()
    expect(screen.queryByText("Could not check your session")).not.toBeInTheDocument()
  })

  test("goes to /login and drops cached data when a page's request says the session was ended elsewhere", async () => {
    vi.mocked(authService.getMe).mockResolvedValueOnce(mockUser).mockRejectedValue(new ApiError("Session expired", 401))
    const fetchSales = vi.fn().mockResolvedValueOnce("Sales list").mockRejectedValue(new ApiError("Session expired", 401))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const Sales = () => {
      const query = useQuery({ queryKey: ["sales"], queryFn: fetchSales })
      return <button onClick={() => query.refetch()}>{query.data as string}</button>
    }
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/dashboard"]}>
          <AuthProvider>
            <Routes>
              <Route path="/login" element={<div>Login Page</div>} />
              <Route element={<ProtectedRoute />}>
                <Route path="/dashboard" element={<Sales />} />
              </Route>
            </Routes>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>
    )

    fireEvent.click(await screen.findByText("Sales list"))

    expect(await screen.findByText("Login Page")).toBeInTheDocument()
    expect(client.getQueryData(["sales"])).toBeUndefined()
  })
})
