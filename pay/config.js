// 결제 설정. 클라이언트 키는 공개돼도 되는 키예요. 시크릿 키는 절대 여기에 넣지 마세요.
// 카드사 심사 통과 후 라이브 키(live_gck_...)로 바꾸면 돼요.
var LUAFIT_PAY = {
  clientKey: "test_gck_c19Cen2gp2cHTtM28leBFoO4WYQDVXhPa8",
  // Cloudflare Worker 주소 (만든 뒤 채우기)
  confirmUrl: "https://luafit-pay.jjjjcccx.workers.dev/confirm"
};
