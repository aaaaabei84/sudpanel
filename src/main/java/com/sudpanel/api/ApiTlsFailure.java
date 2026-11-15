package com.sudpanel.api;

import java.security.cert.CertificateException;
import java.security.cert.CertPathValidatorException;
import java.util.*;
import javax.net.ssl.*;

/** 区分证书拒绝与握手阶段连接中断，绝不以关闭校验解决网络波动。 */
public final class ApiTlsFailure {
    private ApiTlsFailure() {}
    private static List<Throwable> causes(Throwable failure){
        var out=new ArrayList<Throwable>();var seen=Collections.newSetFromMap(new IdentityHashMap<Throwable,Boolean>());
        for(Throwable e=failure;e!=null&&seen.add(e);e=e.getCause())out.add(e);
        return out;
    }
    static boolean certificate(Throwable failure){
        return causes(failure).stream().anyMatch(e->{
            String message=Objects.toString(e.getMessage(),"").toLowerCase(Locale.ROOT);
            return e instanceof CertificateException||e instanceof CertPathValidatorException||e instanceof SSLPeerUnverifiedException
                    ||message.contains("pkix")||message.contains("certificate")||message.contains("subject alternative")||message.contains("no name matching");
        });
    }
    public static boolean interruptedHandshake(Throwable failure){
        if(!(failure instanceof SSLHandshakeException)||certificate(failure))return false;
        return causes(failure).stream().anyMatch(e->{String m=Objects.toString(e.getMessage(),"").toLowerCase(Locale.ROOT);
            return m.contains("remote host terminated the handshake")||m.contains("connection reset")||m.contains("ssl peer shut down incorrectly");});
    }
    static String explain(Throwable failure){
        if(certificate(failure))return "HTTPS 证书校验失败（核对信任CA、域名、有效期与客户端证书；未降低校验要求）";
        if(interruptedHandshake(failure))return "TLS 握手被对端或网络中断（尚未建立安全连接，不等同于证书校验失败）";
        return "TLS 安全连接失败（查看底层异常，核对协议、网络及服务端配置；未降低校验要求）";
    }
}
