# «Гость не приехал» — resell a no-show's nights (BOOKING_NO_SHOW_RESELL_ENABLED)

## Why

K22 manager, 2026-12-14 (Zgoda 13 Lite, 14–15.12): when a guest does not arrive, the team sells the room again on
Booking — in the extranet they set «Номера на продажу» 1 over the still-active booking, Booking then has two active
bookings for the night. With Zodomus connected the extranet is XML-locked, and RentAI sent 0 rooms for every night
of an active booking, so the night could not be resold at all.

## How it works (flag on)

- **Booking card** (calendar, month and timeline): «Гость не приехал» appears on a CONFIRMED booking from its
  check-in day while it still has a night ahead (property timezone). Confirm → status `NO_SHOW`
  (`PATCH /bookings/:id/status`, the transition CONFIRMED → NO_SHOW already existed).
- **Rooms to Booking**: the availability push (`zodomus-availability-push.service.ts`) does not count a NO_SHOW
  booking, so its nights from today go as 1 room — sent at once and awaited, as a cancel does. The booking stays
  active on Booking (booked 1, rooms to sell 1), exactly the extranet practice. Past nights are never pushed.
- **«Гость всё-таки приехал»**: on a NO_SHOW booking with a night ahead, back to CONFIRMED — refused (409) when a
  blocking booking already took one of its nights from today on; rooms are sent again at once.
- **Channel updates keep it** (flag on): a modification from Zodomus or an iCal re-import does not turn NO_SHOW back into
  CONFIRMED (`keepNoShowOnInbound`); a cancellation from the channel still cancels it. The no-show never gets the
  overbooking flag; the resold booking that comes in on its nights does not either (NO_SHOW is not a blocking status).
- **Calendar**: a NO_SHOW booking shows like a cancelled one (ribbon in the timeline, gone from the month), label
  «Гость не приехал». Its nights are not shown as «closed on the channel» although Booking still counts them sold.

## Off (default)

No buttons; a NO_SHOW booking keeps blocking Booking as before; the API refuses NO_SHOW → CONFIRMED.

## Limits

- Airbnb stays closed on those nights on purpose: the push sends them to Airbnb as occupied (its own plan counts a
  night sold on Booking as occupied, so opening them would last only until the next full send).
- Price pushes skip nights with booked > 0 (`isOtaFreeNight`): the no-show night sells at the price already on
  Booking; RentAI cannot change it there.
- Booking itself is not told about the no-show (no Zodomus API for it): mark it in the extranet if needed.
- Manager reports already left NO_SHOW out of revenue (`manager-reports.service.ts`): the booking and its sum stay in
  the card, not in the revenue figures.
- The calendar hides «closed on the channel» on a no-show's nights whatever the reason (the snapshot keeps no reason):
  a night closed by hand on those dates looks free until the next booking update.
- The button is offered only where the property sends rooms to Booking (Zodomus id or a channel row).
- Flag off again: channel updates may turn a NO_SHOW back into CONFIRMED, as before the feature.

## Enable

No migration. Render: `BOOKING_NO_SHOW_RESELL_ENABLED=true`, redeploy. Check on a real no-show: the card button, then
the extranet — «Номера на продажу» 1 and «Активные бронирования» 1 on the nights from today.
