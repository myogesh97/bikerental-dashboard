// Bike listing for bike-shop.html: fetches from Supabase (replacing
// the old static assets/js/bikes-data.js), filters by brand/category,
// and paginates client-side.
//
// The old static site had a fake "availability" tag (a static field with
// no real meaning) - this project's hard rule is "no mocked availability".
// The "Under Maintenance" badge below is NOT that: it's driven by real
// bike_blocks rows via get_active_maintenance_blocks() (admin-set, see
// supabase/migrations/20261130160000_active_maintenance_blocks.sql), so
// it only ever shows when an admin actually blocked the bike right now.
import { supabase } from "./supabase-client.js";

const prefersReducedMotion = window.matchMedia(
  "(prefers-reduced-motion: reduce)"
).matches;

document.addEventListener("DOMContentLoaded", () => {
  const grid = document.getElementById("bikesGrid");
  if (!grid) return;

  const statusRegion = document.getElementById("bikesStatus");
  const form = document.getElementById("bikeFilterForm");
  const category = document.getElementById("filterCategory");
  const brand = document.getElementById("filterBrand");
  // Choices.js enhances the <select> elements in place and keeps them as
  // the source of truth, so category.value/brand.value below keep working
  // unchanged - it's purely a visual replacement for the native dropdown.
  const categoryChoices = new Choices(category, { searchEnabled: false, itemSelectText: "" });
  const brandChoices = new Choices(brand, { searchEnabled: true, itemSelectText: "" });
  const resultsCount = document.getElementById("resultsCount");
  const viewPage = document.getElementById("viewPage");
  const paginationContainer = document.getElementById("paginationContainer");

  const PAGE_SIZE = 8;
  let currentPage = 1;
  let allBikes = [];
  let loadError = null;
  let maintenanceByBikeId = new Map();

  const formatUntil = (isoString) =>
    new Date(isoString).toLocaleDateString("en-IN", { day: "numeric", month: "short" });

  const cardMarkup = (bike) => {
    const until = maintenanceByBikeId.get(bike.id);
    const maintenanceBadge = until
      ? `<span class="status-tag maintenance">Under Maintenance · back ${formatUntil(until)}</span>`
      : "";

    return `
    <div class="col-lg-3 col-sm-6 col-md-4">
        <div class="motorcycle-card" data-category="${bike.category}" data-brand="${bike.brand}">
            <div class="card-image">
                <a href="bike.html?slug=${bike.slug}">
                    <img src="${bike.image_path}" alt="${bike.name}" loading="lazy">
                </a>
                ${maintenanceBadge}
            </div>
            <div class="card-content">
                <h3><a href="bike.html?slug=${bike.slug}">${bike.name}</a></h3>
                <div class="price">&#8377;${(bike.price_paise / 100).toFixed(0)}<span class="per-day">/day</span></div>
                <div class="card-actions">
                    <a href="bike.html?slug=${bike.slug}" class="btn btn-primary">Details</a>
                </div>
            </div>
        </div>
    </div>`;
  };

  const getFilteredBikes = () => {
    const categoryValue = category.value;
    const brandValue = brand.value;

    return allBikes.filter((bike) => {
      const matchCat = categoryValue === "all" || bike.category === categoryValue;
      const matchBrand = brandValue === "all" || bike.brand === brandValue;
      return matchCat && matchBrand;
    });
  };

  const renderPagination = (totalPages) => {
    paginationContainer.innerHTML = "";
    if (totalPages <= 1) return;

    for (let page = 1; page <= totalPages; page++) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "page-numbers" + (page === currentPage ? " current" : "");
      btn.textContent = String(page);
      if (page === currentPage) {
        btn.setAttribute("aria-current", "page");
      }
      btn.addEventListener("click", () => {
        currentPage = page;
        render();
        grid.scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth", block: "start" });
      });
      li.appendChild(btn);
      paginationContainer.appendChild(li);
    }
  };

  const render = () => {
    if (loadError) {
      grid.innerHTML = "";
      paginationContainer.innerHTML = "";
      resultsCount.textContent = "";
      viewPage.textContent = "";
      statusRegion.textContent =
        "We couldn't load the bike listing right now. Please refresh the page or try again shortly.";
      return;
    }

    const filtered = getFilteredBikes();

    if (filtered.length === 0) {
      grid.innerHTML = "";
      paginationContainer.innerHTML = "";
      resultsCount.textContent = "Displaying 0 of 0";
      viewPage.textContent = "";
      statusRegion.textContent = "No bikes match the selected filters.";
      return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    currentPage = Math.min(currentPage, totalPages);

    const start = (currentPage - 1) * PAGE_SIZE;
    const pageBikes = filtered.slice(start, start + PAGE_SIZE);

    statusRegion.textContent = "";
    grid.innerHTML = pageBikes.map(cardMarkup).join("");

    resultsCount.textContent = `Displaying ${pageBikes.length} of ${filtered.length}`;
    viewPage.textContent = `Page ${currentPage} of ${totalPages}`;
    renderPagination(totalPages);
  };

  if (form) {
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      currentPage = 1;
      render();
    });

    form.addEventListener("reset", () => {
      // Choices.js doesn't visually reset on a native form reset (only the
      // underlying <select>'s value does) - sync its display explicitly.
      categoryChoices.setChoiceByValue("all");
      brandChoices.setChoiceByValue("all");
      setTimeout(() => {
        currentPage = 1;
        render();
      }, 0);
    });
  }

  statusRegion.textContent = "Loading bikes…";

  const bikesQuery = supabase
    .from("bikes")
    .select("id,slug,name,brand,category,price_paise,image_path")
    .eq("is_active", true)
    .order("name");

  // Best-effort: if this RPC fails for any reason, bikes still render -
  // just without the maintenance badge - rather than blocking the page.
  const maintenanceQuery = supabase.rpc("get_active_maintenance_blocks");

  Promise.all([bikesQuery, maintenanceQuery]).then(
    ([{ data, error }, { data: maintenanceRows, error: maintenanceError }]) => {
      if (error) {
        loadError = error;
        console.error("Failed to load bikes:", error);
      } else {
        allBikes = data;
      }

      if (maintenanceError) {
        console.error("Failed to load maintenance blocks:", maintenanceError);
      } else if (maintenanceRows) {
        maintenanceByBikeId = new Map(
          maintenanceRows.map((row) => [row.bike_id, row.until_at])
        );
      }

      render();
    }
  );
});
