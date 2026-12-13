import { createServer } from "node:http";

export async function fixture() {
  let writes = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/save") {
      writes++;
      if (url.searchParams.has("disconnect")) { request.socket.destroy(); return; }
      response.writeHead(200).end("ok");
      return;
    }
    if (url.pathname === "/check") {
      response.writeHead(200, { "content-type": "text/html" }).end("<h1>Saved record</h1><p>Expected evidence</p>");
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>QA fixture</title>
      <style>@media(max-width:500px){.wide{display:none}} @media(min-width:501px){.narrow{display:none}}</style>
      <h1>Editor</h1>
      <button class="wide">Wide menu</button><button class="narrow">Narrow menu</button>
      <label>Title <input></label><button onclick="save()">Save</button>
      ${url.searchParams.has("duplicate") ? '<button onclick="save()">Save</button>' : ""}
      <button onclick="replace()">Replace menu</button>
      <a href="/check">Independent read</a>
      <output role="status" aria-label="Save status">Waiting</output>
      <div class="seed"><p class="starting"></p></div><p class="current"></p>
      <script>
        window.dataLayer = [];
        window.dataLayer.push({ event: "startup" });
        document.querySelector(".starting").textContent = localStorage.getItem("draft") ?? "none";
        function replace() {
          const button = document.querySelector(".wide");
          button.replaceWith(button.cloneNode(true));
        }
        function save() {
          const title = document.querySelector("input").value;
          localStorage.setItem("draft", title);
          document.querySelector(".current").textContent = title;
          window.dataLayer.push({ event: "saved", recordId: 7, token: "fixture-private-token" });
          if (location.search.includes("doublePush")) window.dataLayer.push({ event: "saved", recordId: 7 });
          fetch("/save?token=fixture-private-token" + (location.search.includes("disconnect") ? "&disconnect" : ""),
            { method: "POST" }).catch(() => undefined);
          document.querySelector("output").textContent = "Saved";
          if (location.search.includes("burst")) setTimeout(() => {
            for (let index = 0; index < 10000; index++) window.dataLayer.push({ event: "burst" });
          }, 0);
        }
        </script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  return { origin, writes: () => writes, close: () => new Promise(resolve => server.close(resolve)) };
}
