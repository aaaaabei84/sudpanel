package com.sudpanel.api;
import javax.net.ssl.*;
import java.security.cert.CertificateException;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;
class ApiTlsFailureTest {
 @org.junit.jupiter.api.io.TempDir java.nio.file.Path dir;
 @Test @SuppressWarnings("unchecked") void handshakeErrorAfterBodyPublicationIsNeverMarkedSafeToReplay()throws Exception{
  var repo=new ApiRepository(new org.springframework.jdbc.core.JdbcTemplate(new org.springframework.jdbc.datasource.DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("sent.db"))));
  var runner=new ApiRunner(repo,new CodeDictionary(repo),"");
  var spec=new ApiSpec(null,"sent","POST","https://localhost/","{}","{}","","200","0",1000,false,true,null,null);
  var client=org.mockito.Mockito.mock(java.net.http.HttpClient.class);
  org.mockito.Mockito.when(client.sendAsync(org.mockito.ArgumentMatchers.any(),org.mockito.ArgumentMatchers.<java.net.http.HttpResponse.BodyHandler<byte[]>>any())).thenAnswer(call->{
   java.net.http.HttpRequest request=call.getArgument(0);
   request.bodyPublisher().orElseThrow().subscribe(new java.util.concurrent.Flow.Subscriber<java.nio.ByteBuffer>(){
    public void onSubscribe(java.util.concurrent.Flow.Subscription s){s.request(Long.MAX_VALUE);}
    public void onNext(java.nio.ByteBuffer b){} public void onError(Throwable t){} public void onComplete(){}
   });
   return java.util.concurrent.CompletableFuture.failedFuture(new SSLHandshakeException("Remote host terminated the handshake"));
  });
  var clients=(java.util.Map<ApiTransport.Key,java.net.http.HttpClient>)org.springframework.test.util.ReflectionTestUtils.getField(runner,"clients");
  clients.put(ApiTransport.key(spec,1,"",false).neverRedirect(),client);
  var result=runner.executeSceneWithEnvironment(spec,runner.snapshotEnvironment(spec,1L),java.util.Map.of(),null,0,1);
  assertEquals("ERROR",result.verdict());
  assertFalse(new com.fasterxml.jackson.databind.ObjectMapper().readTree(result.metadata()).path("retryableTlsHandshake").asBoolean());
 }

 @Test void handshakeClosureIsDifferentFromCertificateFailure(){
  var closed=new SSLHandshakeException("Remote host terminated the handshake");
  assertTrue(ApiTlsFailure.interruptedHandshake(closed));
  assertTrue(ApiTlsFailure.explain(closed).contains("不等同于证书"));
  var certificate=new SSLHandshakeException("PKIX path building failed");
  assertFalse(ApiTlsFailure.interruptedHandshake(certificate));
  assertTrue(ApiTlsFailure.explain(certificate).startsWith("HTTPS 证书校验失败"));
  closed.initCause(new CertificateException("untrusted"));
  assertFalse(ApiTlsFailure.interruptedHandshake(closed));
  assertFalse(ApiTlsFailure.interruptedHandshake(new SSLException("Connection reset")));
  assertFalse(ApiTlsFailure.interruptedHandshake(new SSLHandshakeException("Received fatal alert: protocol_version")));
 }

 @Test @SuppressWarnings("unchecked") void connectionReplayRequiresUnpublishedBodyAndNoResponse()throws Exception{
  var repo=new ApiRepository(new org.springframework.jdbc.core.JdbcTemplate(new org.springframework.jdbc.datasource.DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("connect.db"))));
  var runner=new ApiRunner(repo,new CodeDictionary(repo),"");
  var client=org.mockito.Mockito.mock(java.net.http.HttpClient.class);
  var spec=new ApiSpec(null,"fixture","POST","http://127.0.0.1:19999/","{}","{}","","200","0",30000,false,true,null,null);
  var env=runner.snapshotEnvironment(spec,1L);
  var clients=(java.util.Map<ApiTransport.Key,java.net.http.HttpClient>)org.springframework.test.util.ReflectionTestUtils.getField(runner,"clients");
  clients.put(ApiTransport.key(spec,1,"",false).neverRedirect(),client);
  record Case(Exception error,boolean publish,boolean respond,boolean retry){}
  var connect=new java.net.http.HttpConnectTimeoutException("HTTP connect timed out");
  var refused=new java.net.ConnectException("connection refused");
  var attempted=new java.util.concurrent.atomic.AtomicReference<java.net.http.HttpRequest>();
  for(var c:java.util.List.of(new Case(connect,false,false,true),new Case(refused,false,false,true),
          new Case(connect,true,false,false),new Case(refused,false,true,false),
          new Case(new java.net.http.HttpTimeoutException("HTTP connect timed out"),false,false,false),
          new Case(new java.io.IOException("connection refused",refused),false,false,false))){
   org.mockito.Mockito.doAnswer(call->{
    java.net.http.HttpRequest request=call.getArgument(0);
    attempted.set(request);
    if(c.publish())request.bodyPublisher().orElseThrow().subscribe(new java.util.concurrent.Flow.Subscriber<java.nio.ByteBuffer>(){
     public void onSubscribe(java.util.concurrent.Flow.Subscription s){s.request(Long.MAX_VALUE);}
     public void onNext(java.nio.ByteBuffer b){} public void onError(Throwable t){} public void onComplete(){}
    });
    if(c.respond()){
     java.net.http.HttpResponse.BodyHandler<byte[]> handler=call.getArgument(1);
     var info=org.mockito.Mockito.mock(java.net.http.HttpResponse.ResponseInfo.class);
     org.mockito.Mockito.when(info.headers()).thenReturn(java.net.http.HttpHeaders.of(java.util.Map.of(),(k,v)->true));
     handler.apply(info);
    }
    return java.util.concurrent.CompletableFuture.failedFuture(c.error());
   }).when(client).sendAsync(org.mockito.ArgumentMatchers.any(),org.mockito.ArgumentMatchers.<java.net.http.HttpResponse.BodyHandler<byte[]>>any());
   var exec=runner.executeSceneWithEnvironment(spec,env,java.util.Map.of(),null,0,1);
   var meta=new com.fasterxml.jackson.databind.ObjectMapper().readTree(exec.metadata());
   assertEquals(c.retry(),meta.path("retryableConnectFailure").asBoolean(false),c.toString());
   assertFalse(meta.path("retryableTlsHandshake").asBoolean(false));
   if(c.error()==connect)assertTrue(exec.reason().contains("建立连接超时"));
   if(c.retry()){
    var terminal=new java.util.concurrent.atomic.AtomicReference<Throwable>();
    attempted.get().bodyPublisher().orElseThrow().subscribe(new java.util.concurrent.Flow.Subscriber<java.nio.ByteBuffer>(){
     public void onSubscribe(java.util.concurrent.Flow.Subscription s){s.request(Long.MAX_VALUE);}
     public void onNext(java.nio.ByteBuffer b){fail("已封闭的旧交换不能再交付正文");}
     public void onError(Throwable t){terminal.set(t);} public void onComplete(){fail("旧发送未中止");}
    });
    assertInstanceOf(java.util.concurrent.CancellationException.class,terminal.get());
   }
  }
 }
}
