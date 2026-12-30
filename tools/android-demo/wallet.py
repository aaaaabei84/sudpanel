"""Run one test-coin grant, debit and refund in the same 测试宿主 session."""
import re
import time

from device import Blocked, Failed


def result_pattern(api):
    return r"^\[OpenPass API\] " + re.escape(api) + r" => ([^\r\n]+)"


def result(d, cursor, api):
    return d.expect_log(cursor, result_pattern(api), timeout=12)[1].strip()


def balance(d):
    cursor = d.button("查询余额", scroll=-4, section=(0.64, 0.31))
    return balance_value(d, cursor)


def balance_value(d, cursor):
    message = result(d, cursor, "sud.getBalance")
    match = re.match(r"总余额[:：]\s*(\d+)\s*[,，]", message)
    if not match:
        raise Blocked("未取得当前游戏币余额")
    try:
        d.visible(r"总余额[:：]"+match[1]+r"(?!\d)", area=(0, 0.06, 1, 0.89))
    except Failed:
        raise Failed("页面显示的总余额与本次查询回调不符") from None
    return int(match[1])


def balance_label(d, mark):
    balance_value(d, mark)
    return "日志中的余额与页面读数一致"


def verify_balance(d, expected):
    # Ledger reads can lag the mutation. Only repeat the read.
    for attempt in range(3):
        if balance(d) == expected:
            return
        if attempt < 2:
            time.sleep(0.5)
    raise Failed("查询余额与本步预期的变动金额不符")


class WalletRun:
    def __init__(self):
        self.baseline = None
        self.debit_cursor = None
        self.debit_bill = None

    def present(self, d, mark):
        self.baseline = balance(d)
        cursor = d.button("赠送 100 币（测试）", scroll=5, section=(0.64, 0.31))
        if not result(d, cursor, "gameServer.coinPresent").startswith("赠送成功"):
            raise Failed("赠送 100 币未返回成功；请核对测试账户再决定是否重跑")
        verify_balance(d, self.baseline + 100)
        return "赠送成功，独立查询确认总余额较起点增加 100 币"

    def deduct(self, d, mark):
        if self.baseline is None or balance(d) != self.baseline + 100:
            raise Blocked("扣款前余额与本轮赠送结果不一致")
        cursor = d.button("购买道具（扣 3 币）", scroll=5, section=(0.64, 0.31))
        message = result(d, cursor, "gameServer.coinDeduct")
        receipt = re.fullmatch(r"购买成功\s*[,，]\s*billNo[:：]\s*([^\s,，]+)\s*[,，]\s*余额[:：]\s*(\d+)", message)
        if not receipt or receipt[1].lower() in ("null", "undefined"):
            raise Failed("未取得本次扣款的有效单号；请先核对流水")
        self.debit_cursor, self.debit_bill = cursor, receipt[1]
        if int(receipt[2]) != self.baseline + 97:
            raise Failed("扣款成功回执中的余额没有减少 3 币")
        verify_balance(d, self.baseline + 97)
        return "取得本轮扣款单号，独立查询确认总余额减少 3 币"

    def refund(self, d, mark):
        if not self.debit_bill:
            raise Blocked("缺少本轮扣款单号，不能操作退回上次扣币")
        # The demo refunds its last bill. Check that our debit is still the
        # sole debit and that nobody has requested a refund since that click.
        log = d.logs(self.debit_cursor)
        debits = re.findall(result_pattern("gameServer.coinDeduct"), log, re.M)
        actions = re.findall(r"^\[OpenPass API\] 调用 gameServer\.(coinDeduct|coinRefund)\s*$", log, re.M)
        if (len(debits) != 1 or actions != ["coinDeduct"]
                or not re.search(r"billNo[:：]\s*" + re.escape(self.debit_bill) + r"\s*[,，]", debits[0])
                or re.search(result_pattern("gameServer.coinRefund"), log, re.M)):
            raise Blocked("上次扣款归属无法确认，请核对本轮流水")
        cursor = d.button("退回上次扣币", scroll=5, section=(0.64, 0.31))
        message = result(d, cursor, "gameServer.coinRefund")
        receipt = re.fullmatch(r"退款成功\s*[,，]\s*余额[:：]\s*(\d+)", message)
        if not receipt or int(receipt[1]) != self.baseline + 100:
            raise Failed("退回回执或回执余额不符；请先核对流水")
        verify_balance(d, self.baseline + 100)
        return "退回本轮扣款后，独立查询确认返还 3 币，本轮净增 100 币"
