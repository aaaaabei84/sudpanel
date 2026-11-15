package com.sudpanel.api;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.Set;
import javax.sql.DataSource;
import org.springframework.jdbc.datasource.AbstractDataSource;
import org.springframework.jdbc.datasource.DataSourceUtils;

/** Reuses the API SQL implementation in the same SQLite with independent tables and indexes. */
final class ModuleApiDataSource extends AbstractDataSource {
    private final DataSource delegate;
    private final String prefix;
    ModuleApiDataSource(DataSource delegate,String scope) {
        if(!Set.of("perf","visibility").contains(scope))throw new IllegalArgumentException("接口目录作用域无效");
        this.delegate=delegate; this.prefix=scope+"_api_";
    }

    @Override public Connection getConnection() throws SQLException { return connection(DataSourceUtils.getConnection(delegate)); }
    @Override public Connection getConnection(String user, String password) throws SQLException {
        return connection(delegate.getConnection(user, password));
    }
    private String sql(String text) {
        // Only repository-authored SQL is rewritten. Bound values (bodies, variables and scripts) stay byte-for-byte intact.
        return text.replaceAll("(?<!perf_)(?<!visibility_)api_", prefix);
    }
    private static Object invoke(Object target, Method method, Object[] args) throws Throwable {
        try { return method.invoke(target, args); }
        catch (InvocationTargetException failure) { throw failure.getCause(); }
    }
    private Connection connection(Connection original) {
        return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[]{Connection.class},
                (proxy, method, args) -> {
                    String name = method.getName();
                    if(name.equals("close")){DataSourceUtils.releaseConnection(original,delegate);return null;}
                    if (Set.of("prepareStatement", "prepareCall", "nativeSQL").contains(name)
                            && args != null && args.length > 0 && args[0] instanceof String statement) {
                        args = args.clone(); args[0] = sql(statement);
                    }
                    Object result = invoke(original, method, args);
                    if (name.equals("createStatement")) return statement((Statement) result, (Connection) proxy);
                    return result;
                });
    }
    private Statement statement(Statement original, Connection connection) {
        return (Statement) Proxy.newProxyInstance(Statement.class.getClassLoader(), new Class<?>[]{Statement.class},
                (proxy, method, args) -> {
                    if (method.getName().equals("getConnection")) return connection;
                    if (Set.of("execute", "executeQuery", "executeUpdate", "executeLargeUpdate", "addBatch")
                            .contains(method.getName()) && args != null && args.length > 0 && args[0] instanceof String text) {
                        args = args.clone(); args[0] = sql(text);
                    }
                    return invoke(original, method, args);
                });
    }
}
