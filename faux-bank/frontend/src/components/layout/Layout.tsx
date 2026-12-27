import { useState } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { Sidebar } from './Sidebar'
import { Header } from './Header'

const pageTitles: Record<string, { title: string; subtitle?: string }> = {
  '/': { title: 'Dashboard', subtitle: 'System overview and key metrics' },
  '/customers': { title: 'Customers', subtitle: 'Onboarding and identity' },
  '/accounts': { title: 'Accounts', subtitle: 'Manage customer accounts' },
  '/transactions': { title: 'Transactions', subtitle: 'View and manage transactions' },
  '/transfers': { title: 'Transfers', subtitle: 'ACH and wires' },
  '/cards': { title: 'Cards', subtitle: 'Issuing and limits' },
  '/loans': { title: 'Loans', subtitle: 'Lending and repayments' },
  '/exchange': { title: 'Exchange', subtitle: 'Currency conversion' },
  '/regulatory': { title: 'Regulatory', subtitle: 'Reports and sanctions checks' },
  '/merchant': { title: 'Merchant Operations', subtitle: 'Payment processing and authorizations' },
  '/agents': { title: 'Agent Management', subtitle: 'Configure API access agents' },
  '/compliance': { title: 'Compliance Center', subtitle: 'KYC and dispute management' },
  '/testing': { title: 'Testing Tools', subtitle: 'Simulation controls and failure injection' },
  '/settings': { title: 'Settings', subtitle: 'System configuration' },
}

export function Layout() {
  const location = useLocation()
  // Start narrow where a full sidebar would crowd out the page
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 1024)

  // Get the base path for matching
  const basePath = '/' + (location.pathname.split('/')[1] || '')
  const pageInfo = pageTitles[basePath] || pageTitles['/']

  return (
    <div className="min-h-screen bg-slate-50">
      <Sidebar collapsed={collapsed} onToggle={() => setCollapsed(!collapsed)} />
      <div className={`transition-all duration-300 ${collapsed ? 'pl-16' : 'pl-64'}`}>
        <Header title={pageInfo.title} subtitle={pageInfo.subtitle} />
        <main className="p-6">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
