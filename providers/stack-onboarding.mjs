// Stack Energy (C+nergy) has no direct sign-up. This asks for a quote; Stack
// emails an offer, and a person accepts it from that email.
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const url = "https://app.cnergy.co.nz/quote";

// The household's most recent bill names its exact ICP. Stack's address
// registry only knows buildings, so for a flat the bill upload is the only
// lookup that returns the right connection.
const defaultBill = fileURLToPath(
  new URL("../data/billy-recent-bill.pdf", import.meta.url),
);

// POST calls the form makes only to look things up. invoice-connection reads
// the ICP off an uploaded bill without submitting anything.
const lookups =
  /\/rest\/v1\/rpc\/(search_addresses|search_street_numbers)$|\/api\/quote\/(registry|invoice-connection)$/;

const hotWaterChoices = [
  "Electric cylinder",
  "Gas",
  "Heat pump",
  "Solar",
  "Not sure",
];

const heatingChoices = [
  "Heat pump",
  "Electric heater",
  "Wood burner",
  "Gas heating",
  "None / not sure",
];

const retailers = [
  "Mercury",
  "Genesis",
  "Contact",
  "Meridian",
  "Pulse Energy",
  "Nova Energy",
];

export function validateStackApplication(customer) {
  if (!customer || typeof customer !== "object") {
    throw Error("Customer configuration required");
  }

  for (const key of [
    "firstName",
    "lastName",
    "email",
    "mobile",
    "icp",
    "streetNumber",
    "street",
    "suburb",
    "currentRetailer",
  ]) {
    if (typeof customer[key] !== "string" || !customer[key].trim()) {
      throw Error("Missing field: " + key);
    }
  }

  if (!/^\d{10}[A-Z0-9]{5}$/i.test(customer.icp)) {
    throw Error("Expected verified 15-character ICP");
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customer.email)) {
    throw Error("Invalid email");
  }
  if (!/^02[012789]\d{6,8}$/.test(customer.mobile)) {
    throw Error("Expected a New Zealand mobile number without spaces");
  }
  if (![1, 2, 3, 4, 5].includes(customer.householdSize)) {
    throw Error("Household size must be 1 to 5");
  }
  if (!hotWaterChoices.includes(customer.hotWater)) {
    throw Error("Select how hot water is heated");
  }
  if (!heatingChoices.includes(customer.heating)) {
    throw Error("Select how the home is heated");
  }
}

const button = (page, name) =>
  page.getByRole("button", { name, exact: typeof name === "string" });

const next = (page) => button(page, "Continue").click();

export const stackOnboarding = Object.freeze({
  id: "stack-energy",
  url,
  termsURL: url,
  paymentSetup: "separate-unverified",
  lookups,
  async prepare(page, customer) {
    validateStackApplication(customer);
    const response = await page.goto(url, { waitUntil: "networkidle" });
    if (!response?.ok() || page.url() !== url) {
      throw Error("Signup unavailable or redirected");
    }

    const bill = customer.billPath || defaultBill;
    let hasBill = false;
    try {
      await access(bill);
      hasBill = true;
    } catch {}

    if (hasBill) {
      // Upload the bill; Stack reads the exact ICP off it. The file input is
      // hidden behind a drop zone, so set it through CDP.
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("DOM.enable");
        // Analysis is synchronous server-side and can take a minute; the app
        // aborts an in-flight analysis when the file input changes again, so
        // set the file once and wait for the response before retrying. A file
        // set before React attaches its listener is silently ignored, hence
        // the fresh query and the single retry.
        await page.waitForSelector("input[type=file]", {
          state: "attached",
          timeout: 15000,
        });
        let uploaded = false;
        for (let attempt = 0; attempt < 2 && !uploaded; attempt++) {
          const landed = page
            .waitForResponse(
              (r) => r.url().includes("/api/quote/invoice-connection"),
              { timeout: 100000 },
            )
            .then((r) => r.ok())
            .catch(() => false);
          const freshDoc = await cdp.send("DOM.getDocument", {
            depth: -1,
            pierce: true,
          });
          const fresh = await cdp.send("DOM.querySelector", {
            nodeId: freshDoc.root.nodeId,
            selector: "input[type=file]",
          });
          if (!fresh.nodeId) {
            throw Error("Stack's bill upload field disappeared");
          }
          await cdp.send("DOM.setFileInputFiles", {
            nodeId: fresh.nodeId,
            files: [bill],
          });
          uploaded = await landed;
        }
        if (!uploaded) {
          throw Error("Stack did not accept the uploaded bill");
        }
      } finally {
        await cdp.detach().catch(() => {});
      }
      // Invoice analysis is server-side and its latency varies widely; the
      // runner allows five minutes in total.
      await page.waitForFunction(
        () => document.body.innerText.includes("Is this your supply address?"),
        undefined,
        { timeout: 180000 },
      );
    } else {
      await page
        .getByPlaceholder("e.g. 12 Queen Street")
        .pressSequentially(customer.street, { delay: 80 });
      const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      await button(
        page,
        new RegExp(
          "^" + literal(customer.street) + "\\s+" + literal(customer.suburb),
          "i",
        ),
      ).click();
      await page
        .getByPlaceholder("Number")
        .pressSequentially(customer.streetNumber, { delay: 120 });
      await button(
        page,
        new RegExp(
          "^" +
            literal(customer.streetNumber) +
            "\\s+" +
            literal(customer.street) +
            "$",
          "i",
        ),
      ).click();
      if (customer.unit) {
        await page.getByPlaceholder("e.g. D4").fill(customer.unit);
      }
      await next(page);
    }

    // Stack looks the connection up. Anything but the configured ICP stops here.
    const confirm = button(page, "This is my address");
    // The button shows disabled until the lookup finishes.
    await confirm.click({ trial: true });
    const shown = await page.locator("body").innerText();
    if (!shown.includes("ICP " + customer.icp.toUpperCase())) {
      throw Error(
        "Stack found a different connection than " +
          customer.icp.toUpperCase() +
          "; check the bill it read",
      );
    }
    await confirm.click();

    await button(page, /^I live here and I am switching/).click();
    if (retailers.includes(customer.currentRetailer)) {
      await button(page, customer.currentRetailer).click();
    } else {
      await button(page, "Other").click();
      await page
        .getByPlaceholder("Which power company?")
        .pressSequentially(customer.currentRetailer);
      await next(page);
    }
    // Uploading a bill answers the bill question beforehand; only the address
    // flow is asked it.
    if (await button(page, "I do not have a bill").count()) {
      await button(page, "I do not have a bill").click();
    }
    await button(page, "Residential").click();

    const selects = page.locator("select:visible");
    await selects.nth(0).selectOption({ index: customer.householdSize });
    await selects.nth(1).selectOption({ label: customer.hotWater });
    await selects.nth(2).selectOption({ label: customer.heating });
    await next(page);

    await page.getByPlaceholder("First name").fill(customer.firstName);
    await page
      .getByPlaceholder("Last name", { exact: true })
      .fill(customer.lastName);
    await next(page);

    const [local, domain] = customer.email.split("@");
    const box = page.locator("input:visible:not([name=xq9])");
    await box.first().fill(local);
    const domains = page.locator("select:visible");
    const known = await domains.locator("option").allTextContents();
    if (known.includes(domain)) {
      await domains.selectOption({ label: domain });
    } else {
      await domains.selectOption({ label: "Other domain" });
      await box.last().fill(domain);
    }
    await next(page);

    await page
      .locator("select:visible")
      .selectOption(customer.mobile.slice(0, 3));
    await page.getByPlaceholder("123 4567").fill(customer.mobile.slice(3));
    await next(page);

    await button(page, "English").click();
    await next(page); // optional message

    const review = await page.locator("body").innerText();
    for (const value of [customer.email, customer.mobile]) {
      if (!review.includes(value)) {
        throw Error("Review screen does not show the supplied details");
      }
    }
    // Consent stays unticked during preparation.
    if (await page.getByRole("checkbox").isChecked()) {
      throw Error("Consent was ticked before authorisation");
    }
    return {
      providerId: "stack-energy",
      state: "review-required",
      termsAccepted: false,
      paymentSetup: "separate-unverified",
    };
  },
  async submit(page) {
    // Called only by the explicitly authorised, journalled runner.
    if (page.url() !== url) {
      throw Error("Not on official quote form");
    }
    await page.getByRole("checkbox").check();
    await button(page, "I agree").click();
    await button(page, "Request a quote").click();
    const sent = page.waitForResponse(
      (r) => r.url().endsWith("/rest/v1/rpc/submit_quote_request"),
      { timeout: 30000 },
    );
    // The form asks for a final confirmation before sending.
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Confirm", exact: true })
      .click();
    return this.receipt(await sent);
  },
  receipt(response) {
    // A stored request is not an offer, an acceptance or a switch.
    return { state: response.ok() ? "quote-requested" : "unconfirmed" };
  },
});
