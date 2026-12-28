import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { Layout } from '@/components/layout/Layout'
import { useSession } from '@/hooks/useQuery'
import {
  Dashboard,
  Accounts,
  AccountDetail,
  Customers,
  CustomerDetail,
  Transactions,
  Cards,
  Transfers,
  Loans,
  LoanDetail,
  Exchange,
  Regulatory,
  Merchant,
  Agents,
  Compliance,
  Connect,
  Testing,
  Settings,
} from '@/pages'

function App() {
  const { token } = useSession()
  if (!token) return <Connect />

  return (
    <BrowserRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<Dashboard />} />
          <Route path="/customers" element={<Customers />} />
          <Route path="/customers/:customerId" element={<CustomerDetail />} />
          <Route path="/accounts" element={<Accounts />} />
          <Route path="/accounts/:accountId" element={<AccountDetail />} />
          <Route path="/transactions" element={<Transactions />} />
          <Route path="/transfers" element={<Transfers />} />
          <Route path="/cards" element={<Cards />} />
          <Route path="/loans" element={<Loans />} />
          <Route path="/loans/:loanId" element={<LoanDetail />} />
          <Route path="/exchange" element={<Exchange />} />
          <Route path="/regulatory" element={<Regulatory />} />
          <Route path="/merchant" element={<Merchant />} />
          <Route path="/agents" element={<Agents />} />
          <Route path="/compliance" element={<Compliance />} />
          <Route path="/testing" element={<Testing />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  )
}

export default App
