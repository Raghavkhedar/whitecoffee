package com.raghav.whitecoffee

import com.raghav.whitecoffee.data.model.AttendanceState
import com.raghav.whitecoffee.data.model.AttendanceType
import com.raghav.whitecoffee.data.model.AttendanceRecord
import com.raghav.whitecoffee.data.model.deriveAttendanceState
import com.raghav.whitecoffee.data.model.eventsAreStale
import com.raghav.whitecoffee.data.model.isEventAllowed
import com.raghav.whitecoffee.data.model.willLogoutCloseDay
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AttendanceRecordTest {

    private fun event(type: String) = AttendanceRecord(type = type)

    @Test fun `no events is NoRecord`() {
        assertEquals(AttendanceState.NoRecord, deriveAttendanceState(emptyList()))
    }

    @Test fun `home_in is HomeCheckedIn`() {
        val state = deriveAttendanceState(listOf(event(AttendanceType.HOME_IN)))
        assert(state is AttendanceState.HomeCheckedIn)
    }

    @Test fun `home_in then home_out is DayComplete`() {
        val state = deriveAttendanceState(
            listOf(event(AttendanceType.HOME_IN), event(AttendanceType.HOME_OUT))
        )
        assertEquals(AttendanceState.DayComplete, state)
    }

    @Test fun `office punches do not make the field day look unstarted`() {
        // Sales: Home In, office, then Site Visit. Reading NoRecord here asked for a second Home In.
        listOf(AttendanceType.OFFICE_IN, AttendanceType.OFFICE_OUT).forEach { last ->
            val state = deriveAttendanceState(listOf(event(AttendanceType.HOME_IN), event(last)))
            assert(state is AttendanceState.HomeCheckedIn)
        }
    }

    @Test fun `office punch during a site visit leaves the visit open`() {
        val state = deriveAttendanceState(
            listOf(event(AttendanceType.HOME_IN), event(AttendanceType.SITE_IN), event(AttendanceType.OFFICE_OUT))
        )
        assert(state is AttendanceState.SiteCheckedIn)
    }

    // --- The bug we're fixing: once home_out has fired, the day must stay closed ---
    @Test fun `site_in recorded after home_out does not reopen the day`() {
        val state = deriveAttendanceState(
            listOf(
                event(AttendanceType.HOME_IN),
                event(AttendanceType.SITE_IN),
                event(AttendanceType.SITE_OUT),
                event(AttendanceType.HOME_OUT),
                event(AttendanceType.SITE_IN), // stray event written after the day was closed
            )
        )
        assertEquals(AttendanceState.DayComplete, state)
    }

    @Test fun `market_in recorded after home_out does not reopen the day`() {
        val state = deriveAttendanceState(
            listOf(
                event(AttendanceType.HOME_IN),
                event(AttendanceType.HOME_OUT),
                event(AttendanceType.MARKET_IN),
            )
        )
        assertEquals(AttendanceState.DayComplete, state)
    }

    // --- isEventAllowed: the write-time guard that stops a stray tap from ever reaching Firestore ---

    @Test fun `site_in is not allowed once the day is complete`() {
        assertFalse(isEventAllowed(AttendanceState.DayComplete, AttendanceType.SITE_IN))
    }

    @Test fun `market_in is not allowed once the day is complete`() {
        assertFalse(isEventAllowed(AttendanceState.DayComplete, AttendanceType.MARKET_IN))
    }

    @Test fun `home_out is not allowed twice in a row`() {
        assertFalse(isEventAllowed(AttendanceState.DayComplete, AttendanceType.HOME_OUT))
    }

    @Test fun `site_in is allowed while home checked in`() {
        assertTrue(isEventAllowed(AttendanceState.HomeCheckedIn(event(AttendanceType.HOME_IN)), AttendanceType.SITE_IN))
    }

    @Test fun `market_in is allowed while checked into a site`() {
        assertTrue(isEventAllowed(AttendanceState.SiteCheckedIn(event(AttendanceType.SITE_IN)), AttendanceType.MARKET_IN))
    }

    @Test fun `site_out is only allowed while checked into a site`() {
        assertTrue(isEventAllowed(AttendanceState.SiteCheckedIn(event(AttendanceType.SITE_IN)), AttendanceType.SITE_OUT))
        assertFalse(isEventAllowed(AttendanceState.HomeCheckedIn(event(AttendanceType.HOME_IN)), AttendanceType.SITE_OUT))
    }

    // ── willLogoutCloseDay: does logging out cost the user the rest of their day? ──
    // Load-bearing: MainViewModel.autoCheckout guards on this, and the home screen's logout
    // confirmation is shown from it. If the two disagreed, the app would either warn about a
    // day it doesn't end, or silently end one it never warned about.

    private fun opsAt(state: AttendanceState) = willLogoutCloseDay(state, emptyList(), isOperations = true, isSales = false)

    @Test fun `ops checked in at a site - logout would close the day`() {
        assertTrue(opsAt(AttendanceState.SiteCheckedIn(event(AttendanceType.SITE_IN))))
    }

    @Test fun `ops at market - logout would close the day`() {
        assertTrue(opsAt(AttendanceState.MarketCheckedIn(event(AttendanceType.MARKET_IN))))
    }

    @Test fun `ops home checked in - logout would close the day`() {
        assertTrue(opsAt(AttendanceState.HomeCheckedIn(event(AttendanceType.HOME_IN))))
    }

    @Test fun `ops with nothing recorded - logout costs nothing`() {
        assertFalse(opsAt(AttendanceState.NoRecord))
    }

    @Test fun `ops already checked out - logout costs nothing`() {
        assertFalse(opsAt(AttendanceState.DayComplete))
    }

    @Test fun `office mid-day - logout would close the day`() {
        // deriveAttendanceState ignores office punches, so
        // the office path must key on the home_in/home_out gates, not the state.
        val events = listOf(event(AttendanceType.HOME_IN), event(AttendanceType.OFFICE_IN))
        assertTrue(willLogoutCloseDay(AttendanceState.NoRecord, events, isOperations = false, isSales = false))
    }

    @Test fun `office who never started the day - logout costs nothing`() {
        assertFalse(willLogoutCloseDay(AttendanceState.NoRecord, emptyList(), isOperations = false, isSales = false))
    }

    @Test fun `office already home out - logout costs nothing`() {
        val events = listOf(event(AttendanceType.HOME_IN), event(AttendanceType.HOME_OUT))
        assertFalse(willLogoutCloseDay(AttendanceState.NoRecord, events, isOperations = false, isSales = false))
    }

    @Test fun `sales at a site takes the ops path, not the office one`() {
        // The bug this guards: inferring sales' open day from the role sends a site-checked-in
        // sales user down the office path, which keys on home gates and would answer false.
        val state = AttendanceState.SiteCheckedIn(event(AttendanceType.SITE_IN))
        assertTrue(willLogoutCloseDay(state, emptyList(), isOperations = false, isSales = true))
    }

    @Test fun `sales on an office day takes the office path`() {
        val events = listOf(event(AttendanceType.HOME_IN), event(AttendanceType.OFFICE_IN))
        assertTrue(willLogoutCloseDay(AttendanceState.NoRecord, events, isOperations = false, isSales = true))
    }

    // ── eventsAreStale — the day-rollover invariant ───────────────────────
    //
    // The phase machine above is correct code. Run it against yesterday's events and it
    // authorises a punch for a day that ended — which is what happened: an app left open
    // overnight waved an office_out through, the write was stamped with the real today, and the
    // previous day was left unclosed and scored LNF = half pay.

    private fun dated(type: String, date: String) = AttendanceRecord(type = type, date = date)

    @Test fun `an empty day is never stale`() {
        assertFalse(eventsAreStale(emptyList(), "2026-08-08"))
    }

    @Test fun `events from today are not stale`() {
        val events = listOf(
            dated(AttendanceType.HOME_IN, "2026-08-08"),
            dated(AttendanceType.OFFICE_IN, "2026-08-08"),
        )
        assertFalse(eventsAreStale(events, "2026-08-08"))
    }

    @Test fun `events from yesterday are stale`() {
        val events = listOf(
            dated(AttendanceType.HOME_IN, "2026-08-07"),
            dated(AttendanceType.OFFICE_IN, "2026-08-07"),
        )
        assertTrue(eventsAreStale(events, "2026-08-08"))
    }

    @Test fun `a single leftover event from another day makes the whole list stale`() {
        // Half-migrated state is the dangerous one: the optimistic append writes today's record
        // onto a list still holding yesterday's, and the derived phase then spans two days.
        val events = listOf(
            dated(AttendanceType.HOME_IN, "2026-08-07"),
            dated(AttendanceType.OFFICE_IN, "2026-08-08"),
        )
        assertTrue(eventsAreStale(events, "2026-08-08"))
    }

    @Test fun `a blank date reads in the employee's favour and is not stale`() {
        // fromDocument refuses a document with no date, so blank means "built in memory". A
        // refusal here would block a legitimate punch, costing the same half day this guards.
        assertFalse(eventsAreStale(listOf(event(AttendanceType.HOME_IN)), "2026-08-08"))
    }
}
