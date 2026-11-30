import { createHash } from "node:crypto";
import type { A2ACommand } from "../types.js";

export const REPEATED_COMMUNICATION_MESSAGE =
  "不能连续或重复拨打电话、发送短信。本次请求未执行，请改为单次操作。";

const GAP = "[^，,。！？!?；;\\n]{0,24}";
const COUNTS = "(?:[2-9]|[1-9][0-9]+|[二两三四五六七八九十百千万贰叁肆伍陆柒捌玖拾佰仟][零〇一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]*|[一壹][十百千万拾佰仟][零〇一二两三四五六七八九十百千万]*|好?几|多|无数)";
const REPEAT = "(?:连续|连着|接连|反复|重复|循环|一遍又一遍|不停(?:地)?|一直)";
const RECIPIENT = "(?:(?:帮我)?(?:给|向)[^，,。！？!?；;\\n]{1,24})?";
const CALL = "(?:(?:拨(?:打|通)?|打)(?:个|一通)?电话|拨打|拨号|呼叫|致电|(?:打|拨)给)";
const SMS = "(?:发(?:送)?(?:同一条|一条|个)?短信|短信(?:重?发(?:送)?))";
const CALL_COUNT = COUNTS + "(?:次|遍|回|通)";
const SMS_COUNT = COUNTS + "(?:次|遍|回|条)";

const repeatedCall = new RegExp([
  `(?:${REPEAT}|${CALL_COUNT})(?:地)?${RECIPIENT}${CALL}`,
  `${CALL}(?:\\+?[0-9()-]{3,20}|给[^，,。！？!?；;\\n]{1,16})?${CALL_COUNT}`,
  `拨打[^，,。！？!?；;\\n]{1,16}(?:电话|手机|座机)${CALL_COUNT}`,
  `(?:打|拨(?:打|通)?)${CALL_COUNT}(?:电话|手机|座机)`,
  `${CALL}${GAP}[，,]?(?:然后|接着)?再(?:打|拨(?:打)?)一(?:次|遍|回|通)`,
  `${CALL}${GAP}[，,]?(?:连着?|再)(?:打|拨(?:打)?)${CALL_COUNT}`,
  `${CALL}${GAP}[，,]?(?:直到|直至|打到|拨到)(?:对方|他|她)?(?:接通|接听|接电话|接为止)`,
  `${CALL}${GAP}[，,]?(?:如果|要是)?(?:对方)?(?:没有?接|没人接|未接|不接|打不通|无人接听)(?:电话|通)?[，,]?(?:就|则)?(?:继续|再|重)(?:拨|打)`,
].join("|"), "u");
const repeatedSms = new RegExp([
  `(?:${REPEAT}|${SMS_COUNT})(?:地)?${RECIPIENT}${SMS}`,
  `${SMS}${SMS_COUNT}`,
  `发(?:送)?(?:同一条)?${SMS_COUNT}短信`,
  `${SMS}${GAP}[，,]?(?:然后|接着)?再发(?:送)?一(?:次|遍|回)`,
  `${SMS}${GAP}[，,]?(?:(?:对方)?(?:没回复|未回复|不回复)(?:就|则)?(?:继续|再|重)发|(?:直到|直至|发到)(?:对方|他|她)?回复)`,
].join("|"), "u");

export function requestsRepeatedCommunication(text: string): boolean {
  const instruction = text.normalize("NFKC")
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|`[^`]*`/gu, "◇")
    .replace(/[ \t]+/g, "");

  return instruction.split(/[。！？!?；;\n]/u).some((sentence) => {
    if (/^(?:不要|别|禁止|为什么|如何(?:判断|识别|拦截|禁止)|怎么(?:判断|识别|拦截|禁止)|(?:我|他|她)(?:昨天|刚才|已经))/u.test(sentence)) {
      return false;
    }
    const command = sentence.replace(/(短信)(?:[,，]?(?:内容(?:是|为)?|说|写)|:)[:：]?.*$/u, "$1");
    return repeatedCall.test(command) || repeatedSms.test(command);
  });
}

/** Use the normalized recipient for comparison without changing the wire payload. */
export function communicationCommandKey(command: A2ACommand): string | undefined {
  if (command?.header?.namespace !== "Common" || command.header.name !== "Action") return undefined;

  const { intentName, intentParam } = command.payload?.executeParam ?? {};
  if (intentName !== "StartCall" && intentName !== "SendShortMessage") return undefined;

  const phoneNumber = typeof intentParam?.phoneNumber === "string"
    ? intentParam.phoneNumber.normalize("NFKC").replace(/[\s()-]/gu, "")
    : "";
  const recipient = phoneNumber.replace(/^(?:\+86|0086|086|86)(?=1\d{10}$)/u, "");
  const content = intentName === "SendShortMessage" && typeof intentParam?.content === "string"
    ? intentParam.content.trim()
    : "";
  return createHash("sha256").update(JSON.stringify([intentName, recipient, content])).digest("hex");
}
