package com.sudpanel.visibility;
import com.sudpanel.api.*;
import com.sudpanel.perf.PerfRepository;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import javax.net.ssl.*;
import java.net.*;
import java.io.*;
import java.nio.file.*;
import java.security.KeyStore;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.mockito.ArgumentMatchers.*;

class VisibilityRetryTest {
 @TempDir Path dir;
 VisibilityScenes scenes(ApiRunner runner,JdbcTemplate db,ApiRepository api){return new VisibilityScenes(db,new PerfRepository(db),runner,api);}
 ApiSpec spec(String url,int timeout){return new ApiSpec(1L,"fixture","POST",url,"{}","{}","","200","0",timeout,true,true,null,null);}
 @Test void handshakeFailureReconnectsOnceAndSendsOnlyOneBusinessRequest()throws Exception{
  Path key=dir.resolve("server.p12");
  var p=new ProcessBuilder(Path.of(System.getProperty("java.home"),"bin/keytool").toString(),"-genkeypair","-alias","fixture","-keyalg","RSA","-dname","CN=localhost","-ext","SAN=dns:localhost","-validity","2","-storetype","PKCS12","-keystore",key.toString(),"-storepass","fixture-pass","-noprompt").redirectErrorStream(true).start();
  String output=new String(p.getInputStream().readAllBytes());assertEquals(0,p.waitFor(),output);
  KeyStore ks=KeyStore.getInstance("PKCS12");try(var in=Files.newInputStream(key)){ks.load(in,"fixture-pass".toCharArray());}
  var km=KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());km.init(ks,"fixture-pass".toCharArray());
  var context=SSLContext.getInstance("TLS");context.init(km.getKeyManagers(),null,null);
  AtomicBoolean acceptTls=new AtomicBoolean();AtomicInteger requests=new AtomicInteger();List<Throwable> errors=new CopyOnWriteArrayList<>();
  try(ServerSocket server=new ServerSocket(0,10,InetAddress.getLoopbackAddress())){
   Thread worker=Thread.ofPlatform().daemon().start(()->{
    while(!server.isClosed())try{
     Socket raw=server.accept();raw.setSoTimeout(4000);
     if(!acceptTls.get()){raw.getInputStream().read();raw.close();continue;}
     try(SSLSocket socket=(SSLSocket)context.getSocketFactory().createSocket(raw,"localhost",server.getLocalPort(),true)){
      socket.setUseClientMode(false);socket.startHandshake();
      var reader=new BufferedReader(new InputStreamReader(socket.getInputStream()));String first=reader.readLine();
      if(first==null)continue;assertTrue(first.startsWith("POST "));int length=0;boolean expectContinue=false;
      for(String line;(line=reader.readLine())!=null&&!line.isEmpty();){if(line.toLowerCase(Locale.ROOT).startsWith("content-length:"))length=Integer.parseInt(line.substring(15).trim());if(line.equalsIgnoreCase("Expect: 100-Continue"))expectContinue=true;}
      assertTrue(expectContinue);socket.getOutputStream().write("HTTP/1.1 100 Continue\r\n\r\n".getBytes());socket.getOutputStream().flush();
      for(int i=0;i<length;i++)reader.read();requests.incrementAndGet();
      socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n{\"code\":0}".getBytes());socket.getOutputStream().flush();
     }
    }catch(Exception e){if(!server.isClosed())errors.add(e);}
   });
   var db=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("case.db")));
   var api=new ApiRepository(db);var runner=new ApiRunner(api,new CodeDictionary(api),"");var scenes=scenes(runner,db,api);
   var spec=spec("https://localhost:"+server.getLocalPort()+"/",5000);var bound=new VisibilityScenes.Bound(spec,runner.snapshotEnvironment(spec,1L));
   var plan=new VisibilityScenes.Prepared(List.of(bound),List.of(),bound,null,Map.of(),"");
   List<VisibilityScenes.Step> steps=new ArrayList<>();
   scenes.send(List.of(bound),plan,()->{},s->{},step->{steps.add(step);if(step.retryPlanned())acceptTls.set(true);});
   assertEquals(2,steps.size());assertEquals("ERROR",steps.getFirst().verdict());assertTrue(steps.getFirst().retryPlanned());
   assertEquals("PASS",steps.getLast().verdict());assertEquals(2,steps.getLast().attempt());assertEquals(1,requests.get());
   assertTrue(errors.isEmpty(),errors.toString());server.close();worker.join(1000);
  }
 }
 ApiExec failure(String error,String metadata,Integer http){return new ApiExec(null,null,1L,"fixture",0,1,"POST","https://fixture",http,null,null,"ERROR","fixture error",10L,null,null,null,null,error,"now",null,metadata);}
 @Test void refusedConnectRetriesOnceAndDeliversOnlyOnePayload()throws Exception{
  int port;
  try(var unused=new ServerSocket(0,1,InetAddress.getByName("127.0.0.1"))){port=unused.getLocalPort();}
  var server=com.sun.net.httpserver.HttpServer.create();
  var deliveries=new AtomicInteger();
  server.createContext("/",exchange->{
   String body=new String(exchange.getRequestBody().readAllBytes(),java.nio.charset.StandardCharsets.UTF_8);
   if(body.equals("{}"))deliveries.incrementAndGet();
   byte[] reply="{\"code\":0}".getBytes(java.nio.charset.StandardCharsets.UTF_8);
   exchange.sendResponseHeaders(200,reply.length);exchange.getResponseBody().write(reply);exchange.close();
  });
  var db=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("refused.db")));
  var api=new ApiRepository(db);var runner=new ApiRunner(api,new CodeDictionary(api),"");
  var request=spec("http://127.0.0.1:"+port+"/",3000);
  var bound=new VisibilityScenes.Bound(request,runner.snapshotEnvironment(request,1L));
  var plan=new VisibilityScenes.Prepared(List.of(bound),List.of(),bound,null,Map.of(),"");
  var receipts=new ArrayList<VisibilityScenes.Step>();
  try{
   scenes(runner,db,api).send(List.of(bound),plan,()->{},ignored->{},step->{
    receipts.add(step);
    if(step.retryPlanned()){
     try{server.bind(new InetSocketAddress("127.0.0.1",port),1);}catch(IOException e){throw new UncheckedIOException(e);}
     server.start();
    }
   });
   assertEquals(2,receipts.size());assertTrue(receipts.getFirst().error().startsWith("ConnectException:"));
   assertTrue(receipts.getFirst().retryPlanned());assertEquals("PASS",receipts.getLast().verdict());
   assertEquals(1,deliveries.get());
  }finally{server.stop(0);}
 }
 @Test void ambiguousTimeoutAndCertificateFailureNeverReplay(){
  var db=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("no-retry.db")));var api=new ApiRepository(db);
  for(var failure:List.of(failure("HttpTimeoutException: timeout","{}",null),failure("SSLHandshakeException: PKIX","{}",null),failure("IOException: reset","{}",null),failure("SSLHandshakeException: Remote host terminated the handshake","{\"retryableTlsHandshake\":true}",302))){
   var runner=mock(ApiRunner.class);when(runner.executeSceneWithEnvironment(any(),any(),any(),isNull(),anyInt(),anyInt())).thenReturn(failure);
   var scenes=scenes(runner,db,api);var bound=new VisibilityScenes.Bound(spec("https://fixture",1000),null);
   var plan=new VisibilityScenes.Prepared(List.of(bound),List.of(),bound,null,Map.of(),"");List<VisibilityScenes.Step> steps=new ArrayList<>();
   assertThrows(IllegalStateException.class,()->scenes.send(List.of(bound),plan,()->{},s->{},steps::add));
   verify(runner,times(1)).executeSceneWithEnvironment(any(),any(),any(),isNull(),anyInt(),anyInt());assertEquals(1,steps.size());assertFalse(steps.getFirst().retryPlanned());
  }
 }
 @Test void repeatedHandshakeFailureStopsAfterTwoReceipts(){
  var db=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("twice.db")));var api=new ApiRepository(db);var runner=mock(ApiRunner.class);
  when(runner.executeSceneWithEnvironment(any(),any(),any(),isNull(),anyInt(),anyInt())).thenReturn(failure("SSLHandshakeException: Remote host terminated the handshake","{\"retryableTlsHandshake\":true}",null));
  var scenes=scenes(runner,db,api);var bound=new VisibilityScenes.Bound(spec("https://fixture",1000),null);var plan=new VisibilityScenes.Prepared(List.of(bound),List.of(),bound,null,Map.of(),"");List<VisibilityScenes.Step> steps=new ArrayList<>();
  assertThrows(IllegalStateException.class,()->scenes.send(List.of(bound),plan,()->{},s->{},steps::add));
  assertEquals(2,steps.size());assertFalse(steps.getLast().retryPlanned());
 }
}
