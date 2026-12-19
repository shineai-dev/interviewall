export function FailureHint({error}: {error?: string | null}) {
  // Older records contain internal codes. New messages are service-generated.
  return <p>{error && /[\u4e00-\u9fff]/.test(error)
    ? error
    : "模型请求失败或返回内容不符合要求，可在「调用诊断」查看连接状态。"}</p>;
}
