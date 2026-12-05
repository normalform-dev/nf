// A stand-in for `MapepireServer --single` that needs no Java, for the client's protocol tests. It answers
// each request on its own timer, so replies can come back out of order. The request's `sql` picks a behaviour:
//   "sleep <ms>"   reply after <ms> milliseconds
//   "fail"         reply with success false, an SQLSTATE and a vendor code
//   "split"        write a non-protocol line, then the reply in pieces that cut a multi-byte character in two
//   "crash"        exit with code 4 without replying, after a line on standard error
//   "echo"         reply with the request itself as the only row
//   "nosuccess"    reply without a success field, as the server once did after an OutOfMemoryError
//   "noise"        write 100 lines that are not protocol, then exit with code 4
//   "big <n>"      reply with one row holding a string of <n> characters, written in 64 KiB pieces
import { StringDecoder } from "node:string_decoder";

const reply = (r) => process.stdout.write(`${JSON.stringify(r)}\n`);
const decoder = new StringDecoder("utf8");
let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += decoder.write(chunk);
  for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
    const line = buffered.slice(0, nl);
    buffered = buffered.slice(nl + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));

function handle(req) {
  const ok = (extra = {}) => reply({ id: req.id, success: true, ...extra });
  if (req.type === "exit") {
    ok();
    process.exit(0);
  }
  if (req.type === "connect")
    return req.password === "wrong"
      ? reply({
          id: req.id,
          success: false,
          error: `bad password ${req.password}`,
          sql_state: "28P01",
          sql_rc: 0,
        })
      : ok({ job: null });
  if (req.type === "cancel") return ok({ running: true, executing: true });
  const sql = String(req.sql ?? "");
  const block = (data) =>
    ok({
      metadata: {
        column_count: 1,
        columns: [
          {
            name: "v",
            label: "v",
            type: "text",
            jdbc_type: 12,
            precision: 0,
            scale: 0,
            display_size: 0,
          },
        ],
      },
      data,
      is_done: true,
      has_results: true,
      update_count: -1,
      execution_time: 1,
    });
  if (sql.startsWith("sleep "))
    return setTimeout(() => block([[sql]]), Number(sql.slice(6)));
  if (sql === "fail")
    return reply({
      id: req.id,
      success: false,
      error: "no such table",
      sql_state: "42P01",
      sql_rc: -204,
      timed_out: false,
    });
  if (sql === "crash") {
    process.stderr.write("java.lang.OutOfMemoryError: pretend\n");
    process.exit(4);
  }
  if (sql === "split") {
    process.stdout.write("Picked up JAVA_TOOL_OPTIONS: not protocol\n");
    const bytes = Buffer.from(
      `${JSON.stringify({ id: req.id, success: true, data: [["héllo €"]], is_done: true })}\n`,
    );
    const cut = bytes.indexOf(Buffer.from("€")) + 1;
    process.stdout.write(bytes.subarray(0, cut));
    return setTimeout(() => process.stdout.write(bytes.subarray(cut)), 20);
  }
  if (sql === "echo") return block([[req]]);
  if (sql === "nosuccess") return reply({ id: req.id, execution_time: 270 });
  if (sql === "noise") {
    for (let i = 0; i < 100; i++) process.stdout.write(`noise line ${i}\n`);
    return process.stdout.write("", () => process.exit(4));
  }
  if (sql.startsWith("big ")) {
    const line = Buffer.from(
      `${JSON.stringify({ id: req.id, success: true, data: [["x".repeat(Number(sql.slice(4)))]], is_done: true })}\n`,
    );
    for (let i = 0; i < line.length; i += 65536)
      process.stdout.write(line.subarray(i, i + 65536));
    return;
  }
  return block([[sql]]);
}
