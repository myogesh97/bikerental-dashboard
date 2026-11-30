// Phase 3: the booking-hold widget on bike.html. All pricing/availability
// decisions are made server-side (create_booking_hold/get_bike_blocked_ranges,
// supabase/migrations/20261128120000_booking_functions.sql) - this file only
// renders what the backend returns and never computes a price itself, per
// the "client never sends a price" hard rule (it also never INVENTS one for
// display - the on-page nights x price preview mirrors the same math the
// database will do, so there's no discrepancy, but the database result is
// always what actually gets stored).
import { supabase } from "./supabase-client.js";
import { getSession } from "./auth.js";
import { formatDate, formatRange } from "./format.js";

function istToday() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export async function initBookingWidget(container, bike) {
  const session = await getSession();
  const today = istToday();

  // get_bike_blocked_ranges is anon-callable by design (checking
  // availability shouldn't require an account) - render the ranges list
  // and the login-gated form/prompt as independent pieces so a logged-out
  // visitor actually gets to see it, instead of never reaching the code
  // path that calls it.
  container.innerHTML = `
    <h2>Book this bike</h2>
    <p id="bookingUnavailableRanges" class="booking-unavailable-note" aria-live="polite"></p>
    ${
      session
        ? `
    <form id="bookingForm" class="booking-form">
      <div class="booking-dates">
        <div class="booking-date-field">
          <label for="bookingStart" class="form-label">Pickup date</label>
          <input type="text" id="bookingStart" class="form-control" placeholder="Select date" autocomplete="off" required>
        </div>
        <div class="booking-date-field">
          <label for="bookingEnd" class="form-label">Return date</label>
          <input type="text" id="bookingEnd" class="form-control" placeholder="Select date" autocomplete="off" required>
        </div>
      </div>
      <p id="bookingSummary" class="booking-summary" aria-live="polite"></p>
      <p id="bookingError" class="booking-error" role="alert" hidden></p>
      <button type="submit" id="bookingSubmit" class="btn btn-primary">Check availability &amp; hold</button>
    </form>
    <div id="bookingHoldPanel" class="booking-hold-panel" hidden aria-live="polite"></div>
    `
        : `<p class="unavailable-note">Please <a href="login.html">log in</a> to book this bike online, or use the contact button below.</p>`
    }
  `;

  const rangesEl = container.querySelector("#bookingUnavailableRanges");

  // Populated by loadUnavailableRanges and read by isBlockedDay/overlap
  // checks below - declared here (not inside loadUnavailableRanges) so a
  // refresh after cancel/a failed submit updates the same closure the
  // pickers and onChange handlers already read from.
  let blockedRanges = [];
  let fpStart = null;
  let fpEnd = null;

  // Mirrors the half-open [start_at, end_at) semantics create_booking_hold
  // uses server-side (tstzrange overlap) - a day is blocked if it falls on
  // or after start_at and strictly before end_at, so the checkout day
  // itself stays pickable.
  function isBlockedDay(date) {
    return blockedRanges.some((r) => date >= new Date(r.start_at) && date < new Date(r.end_at));
  }

  function findOverlappingRange(startStr, endStr) {
    if (!startStr || !endStr) return null;
    const start = new Date(startStr);
    const end = new Date(endStr);
    return blockedRanges.find((r) => start < new Date(r.end_at) && end > new Date(r.start_at)) || null;
  }

  function refreshDisabledDates() {
    if (!fpStart || !fpEnd) return;
    fpStart.set("disable", [isBlockedDay]);
    fpEnd.set("disable", [isBlockedDay]);
  }

  async function loadUnavailableRanges() {
    const { data, error } = await supabase.rpc("get_bike_blocked_ranges", { p_bike_id: bike.id });
    if (error) {
      console.error("Failed to load availability:", error);
      rangesEl.textContent = "";
      return;
    }
    blockedRanges = data || [];
    rangesEl.textContent = blockedRanges.length
      ? `Currently unavailable: ${blockedRanges.map((r) => formatRange(r.start_at, r.end_at)).join(", ")}`
      : "";
    refreshDisabledDates();
  }

  loadUnavailableRanges();

  if (!session) return;

  const form = container.querySelector("#bookingForm");
  const startInput = container.querySelector("#bookingStart");
  const endInput = container.querySelector("#bookingEnd");
  const summaryEl = container.querySelector("#bookingSummary");
  const errorEl = container.querySelector("#bookingError");
  const submitBtn = container.querySelector("#bookingSubmit");
  const holdPanel = container.querySelector("#bookingHoldPanel");

  let holdTimer = null;
  let currentBooking = null;
  let razorpayScriptPromise = null;

  function checkSelectionOverlap() {
    const overlap = findOverlappingRange(startInput.value, endInput.value);
    if (overlap) {
      showError(
        `This bike is unavailable from ${formatRange(overlap.start_at, overlap.end_at)}. Please choose dates outside that period.`
      );
      submitBtn.disabled = true;
      return true;
    }
    submitBtn.disabled = false;
    return false;
  }

  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function clearError() {
    errorEl.hidden = true;
    errorEl.textContent = "";
  }

  function updateSummary() {
    const start = startInput.value;
    const end = endInput.value;
    if (!start || !end) {
      summaryEl.textContent = "";
      return;
    }
    const nights = Math.round((new Date(end) - new Date(start)) / 86400000);
    if (nights <= 0) {
      summaryEl.textContent = "";
      return;
    }
    const amountRupees = ((nights * bike.price_paise) / 100).toFixed(0);
    summaryEl.textContent = `${nights} night${nights === 1 ? "" : "s"} × ₹${(bike.price_paise / 100).toFixed(0)}/day = ₹${amountRupees}`;
  }

  // Loaded lazily (only once a hold exists) rather than on every page
  // load, and cached so a second "Pay now" click doesn't re-inject it.
  function loadRazorpayCheckout() {
    if (window.Razorpay) return Promise.resolve();
    if (!razorpayScriptPromise) {
      razorpayScriptPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://checkout.razorpay.com/v1/checkout.js";
        script.onload = resolve;
        script.onerror = () => reject(new Error("Could not load the payment form. Check your connection and try again."));
        document.head.appendChild(script);
      });
    }
    return razorpayScriptPromise;
  }

  // The Razorpay Checkout "payment succeeded" handler is a UX signal
  // only, not the trust boundary - the booking only actually moves to
  // 'confirmed' once the razorpay-webhook Edge Function verifies the
  // payment server-side. So after Checkout closes, poll the booking
  // row for a few seconds rather than assuming success.
  async function waitForConfirmation(bookingId) {
    for (let attempt = 0; attempt < 15; attempt++) {
      const { data, error } = await supabase
        .from("bookings")
        .select("status")
        .eq("id", bookingId)
        .single();
      if (!error && data && data.status === "confirmed") return true;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return false;
  }

  async function payNow() {
    if (!currentBooking) return;
    const bookingId = currentBooking.id;
    const payBtn = holdPanel.querySelector("#bookingPayNow");
    if (payBtn) {
      payBtn.disabled = true;
      payBtn.textContent = "Loading payment form…";
    }

    // Pause the countdown while Checkout is open - renderCountdown
    // rebuilds the whole panel's innerHTML every second, which would
    // wipe out this button's disabled/loading state (and detach its
    // listener) mid-payment. Resumed on dismiss/failure; left paused
    // on success, since the panel is replaced with a confirmation.
    clearInterval(holdTimer);

    function resumeCountdown() {
      clearInterval(holdTimer);
      holdTimer = setInterval(() => renderCountdown(currentBooking), 1000);
    }

    try {
      await loadRazorpayCheckout();

      const { data: authSession } = await supabase.auth.getSession();
      const { data: order, error: orderError } = await supabase.functions.invoke("create-payment-order", {
        body: { booking_id: bookingId },
      });

      if (orderError || order?.error) {
        throw new Error(order?.error || orderError.message || "Could not start payment. Please try again.");
      }

      // Checkout closes itself when the hold runs out, so a payment can't
      // complete after the slot may already have gone to someone else.
      const secondsLeft = Math.floor((new Date(currentBooking.hold_expires_at).getTime() - Date.now()) / 1000);
      if (secondsLeft < 60) {
        throw new Error("Your hold is about to expire. Please cancel it and start a new booking.");
      }

      const razorpay = new window.Razorpay({
        key: order.key_id,
        amount: order.amount,
        currency: order.currency,
        order_id: order.order_id,
        timeout: secondsLeft,
        name: "Batmobilz",
        description: `Booking ${order.booking_reference}`,
        prefill: { email: authSession?.session?.user?.email || "" },
        handler: async () => {
          holdPanel.innerHTML = `<p>Confirming your payment&hellip;</p>`;
          clearInterval(holdTimer);
          const confirmed = await waitForConfirmation(bookingId);
          holdPanel.innerHTML = confirmed
            ? `<p>Booking confirmed! Reference <strong>${currentBooking.reference}</strong>.</p><p><a href="my-bookings.html">View my bookings</a></p>`
            : `<p>Payment received - confirming your booking is taking longer than usual. Check <a href="my-bookings.html">My Bookings</a> shortly.</p>`;
        },
        modal: {
          ondismiss: () => {
            if (payBtn) {
              payBtn.disabled = false;
              payBtn.textContent = "Pay now";
            }
            resumeCountdown();
          },
        },
      });

      razorpay.on("payment.failed", () => {
        if (payBtn) {
          payBtn.disabled = false;
          payBtn.textContent = "Pay now";
        }
        holdPanel.insertAdjacentHTML(
          "beforeend",
          `<p class="booking-error" role="alert">Payment failed. You can try again before the hold expires.</p>`
        );
        resumeCountdown();
      });

      razorpay.open();
    } catch (err) {
      console.error("Failed to start payment:", err);
      if (payBtn) {
        payBtn.disabled = false;
        payBtn.textContent = "Pay now";
      }
      holdPanel.insertAdjacentHTML(
        "beforeend",
        `<p class="booking-error" role="alert">${err.message || "Could not start payment. Please try again."}</p>`
      );
      resumeCountdown();
    }
  }

  function renderCountdown(booking) {
    const msLeft = new Date(booking.hold_expires_at).getTime() - Date.now();
    if (msLeft <= 0) {
      clearInterval(holdTimer);
      holdPanel.innerHTML = `<p>Your hold on this booking has expired.</p><button type="button" id="bookingRestart" class="btn btn-wishlist">Start over</button>`;
      holdPanel.querySelector("#bookingRestart").addEventListener("click", () => window.location.reload());
      return;
    }
    const minutes = Math.floor(msLeft / 60000);
    const seconds = Math.floor((msLeft % 60000) / 1000);
    holdPanel.innerHTML = `
      <p>Booking held &mdash; reference <strong>${booking.reference}</strong>.</p>
      <p>${formatRange(booking.start_at, booking.end_at)} &middot; ₹${(booking.advance_amount_paise / 100).toFixed(0)} due</p>
      <p>Hold expires in <strong>${minutes}:${String(seconds).padStart(2, "0")}</strong>.</p>
      <button type="button" id="bookingPayNow" class="btn btn-primary">Pay now</button>
      <button type="button" id="bookingCancel" class="btn btn-wishlist">Cancel hold</button>
    `;
    holdPanel.querySelector("#bookingPayNow").addEventListener("click", payNow);
    holdPanel.querySelector("#bookingCancel").addEventListener("click", cancelHold);
  }

  function showHold(booking) {
    currentBooking = booking;
    form.hidden = true;
    rangesEl.hidden = true;
    holdPanel.hidden = false;
    renderCountdown(booking);
    holdTimer = setInterval(() => renderCountdown(booking), 1000);
  }

  fpStart = flatpickr(startInput, {
    dateFormat: "Y-m-d",
    altInput: true,
    altFormat: "D, j M Y",
    minDate: today,
    disableMobile: true,
    disable: [isBlockedDay],
    onChange: () => {
      fpEnd.set("minDate", startInput.value || today);
      clearError();
      updateSummary();
      checkSelectionOverlap();
    },
  });
  fpEnd = flatpickr(endInput, {
    dateFormat: "Y-m-d",
    altInput: true,
    altFormat: "D, j M Y",
    minDate: today,
    disableMobile: true,
    disable: [isBlockedDay],
    onChange: () => {
      clearError();
      updateSummary();
      checkSelectionOverlap();
    },
  });
  refreshDisabledDates();

  async function cancelHold() {
    if (!currentBooking) return;
    const bookingId = currentBooking.id;
    const cancelBtn = holdPanel.querySelector("#bookingCancel");
    if (cancelBtn) cancelBtn.disabled = true;

    const { error } = await supabase.rpc("cancel_booking_hold", { p_booking_id: bookingId });

    if (error) {
      console.error("Failed to cancel hold:", error);
      // Don't tear down currentBooking/holdTimer on failure - the hold is
      // still live server-side, so the countdown should keep running and
      // the Cancel button should keep working on retry, not silently
      // no-op forever because this cleared its own state too early. The
      // form (and its #bookingError) is hidden while a hold panel is
      // shown, so the error has to render inside the hold panel itself.
      if (cancelBtn) {
        cancelBtn.disabled = false;
        cancelBtn.insertAdjacentHTML(
          "afterend",
          `<p class="booking-error" role="alert">Couldn't cancel the hold. Please try again.</p>`
        );
      }
      return;
    }

    clearInterval(holdTimer);
    currentBooking = null;
    holdPanel.hidden = true;
    form.hidden = false;
    rangesEl.hidden = false;
    form.reset();
    fpStart.clear();
    fpEnd.clear();
    updateSummary();
    loadUnavailableRanges();
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearError();

    // Belt-and-suspenders: onChange already disables the button once the
    // selection overlaps a known block, but re-check here too in case a
    // block landed between the last keystroke and submit (e.g. another
    // tab's admin action) - cheaper than a round trip to find out server-side.
    if (checkSelectionOverlap()) return;

    submitBtn.disabled = true;
    submitBtn.textContent = "Checking availability…";

    const { data, error } = await supabase.rpc("create_booking_hold", {
      p_bike_id: bike.id,
      p_start_date: startInput.value,
      p_end_date: endInput.value,
    });

    submitBtn.disabled = false;
    submitBtn.textContent = "Check availability & hold";

    if (error) {
      showError(error.message || "Couldn't create a hold for these dates. Please try different dates.");
      loadUnavailableRanges();
      return;
    }

    showHold(data);
  });

  loadUnavailableRanges();
}
