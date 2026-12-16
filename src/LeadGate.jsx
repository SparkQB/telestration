import { useState } from 'react'
import { supabase } from './supabase.js'
import sparkqbLogo from './assets/sparkqb-logo.svg'

const ROLES = [
  { id: 'athlete_parent', label: 'Athlete / Parent' },
  { id: 'coach',          label: 'Coach' },
]

const STORAGE_KEY = 'sparkqb_lead_submitted'

export function isLeadSubmitted() {
  return !!localStorage.getItem(STORAGE_KEY)
}

export default function LeadGate({ onUnlock }) {
  const [email,     setEmail]     = useState('')
  const [role,      setRole]      = useState('athlete_parent')
  const [loading,   setLoading]   = useState(false)
  const [error,     setError]     = useState('')

  async function handleSubmit(e) {
    e.preventDefault()
    if (!email.trim() || !/\S+@\S+\.\S+/.test(email)) {
      setError('Please enter a valid email address.')
      return
    }
    setLoading(true)
    setError('')
    try {
      const { error: sbError } = await supabase
        .from('leads')
        .insert([{ email: email.trim().toLowerCase(), role }])

      if (sbError && sbError.code !== '23505') {
        // 23505 = duplicate — still let them in
        throw sbError
      }

      localStorage.setItem(STORAGE_KEY, email.trim().toLowerCase())
      onUnlock()
    } catch (err) {
      console.error('Lead gate error:', err)
      setError('Something went wrong. Please try again.')
      setLoading(false)
    }
  }

  return (
    <div className="gate-overlay">
      <div className="gate-hero">
        <div className="gate-nav">
          <img src={sparkqbLogo} alt="SparkQB" className="gate-logo" />
          <span className="gate-tag">Free to use</span>
        </div>

        <div className="gate-modal">
          <h1 className="gate-title">Film Tool</h1>
          <p className="gate-sub">Break down your film frame by frame. <em>Enter your email to get started.</em></p>

          <form onSubmit={handleSubmit} className="gate-form">
            <label className="gate-field">
              <span className="gate-field-label">Email</span>
              <input
                className="gate-input"
                type="email"
                placeholder="you@email.com"
                value={email}
                onChange={e => setEmail(e.target.value)}
                autoComplete="email"
                autoFocus
                required
              />
            </label>

            <div className="gate-field">
              <span className="gate-field-label">I am a</span>
              <div className="gate-roles">
                {ROLES.map(r => (
                  <button
                    key={r.id}
                    type="button"
                    className={`gate-role-btn ${role === r.id ? 'active' : ''}`}
                    onClick={() => setRole(r.id)}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>

            {error && <p className="gate-error">{error}</p>}

            <button type="submit" className="gate-submit" disabled={loading}>
              {loading ? 'Loading…' : 'Get started'}
              <span className="arrow-box" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M5 12h14M12 5l7 7-7 7"/>
                </svg>
              </span>
            </button>
          </form>

          <p className="gate-fine">No password needed. No spam.</p>
        </div>
      </div>
    </div>
  )
}
