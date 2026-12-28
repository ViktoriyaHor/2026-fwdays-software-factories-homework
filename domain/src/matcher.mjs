// Stub matcher: reads all of stdin and always answers "no ticket".
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  console.log(JSON.stringify({ ticket_id: null }));
});
