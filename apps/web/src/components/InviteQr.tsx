import { useMemo } from 'react';
import qrcode from 'qrcode-generator';

export function InviteQr({ link }: { link: string }) {
  const dataUrl = useMemo(() => {
    const code = qrcode(0, 'M');
    code.addData(link);
    code.make();
    return code.createDataURL(4, 16);
  }, [link]);
  return <img className="invite-qr" src={dataUrl} alt="房间邀请二维码" width="176" height="176"/>;
}
