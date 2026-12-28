import React from 'react'
import ReactDOM from 'react-dom/client'
import CustomerMenu from './CustomerMenu'
import GuestOrderStatus from './GuestOrderStatus'
import './index.css'

// /order-status?token=... is the guest tracking/bill/pay page linked from
// the QR order confirmation; everything else is the QR menu.
const isGuestStatus = window.location.pathname.startsWith('/order-status')
  || new URLSearchParams(window.location.search).has('token')

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {isGuestStatus ? <GuestOrderStatus /> : <CustomerMenu />}
  </React.StrictMode>,
)
