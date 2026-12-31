package dev.relay;

import jakarta.servlet.DispatcherType;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.security.Principal;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpMethod;
import org.springframework.security.authentication.AuthenticationServiceException;
import org.springframework.security.authentication.ProviderManager;
import org.springframework.security.authentication.dao.DaoAuthenticationProvider;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.UsernamePasswordAuthenticationFilter;
import org.springframework.security.web.csrf.CsrfFilter;
import org.springframework.security.web.csrf.HttpSessionCsrfTokenRepository;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration
class SecurityConfig implements WebMvcConfigurer {
    // A second tab may have replaced the cookie while this editor was offline.
    // The header can only restrict access. Spring still supplies the identity.
    @Override public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(new HandlerInterceptor() {
            @Override public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
                // An async save was already checked when it arrived. Only its result returns here.
                if (request.getDispatcherType() == DispatcherType.ASYNC) return true;
                String expected = request.getHeader("X-Relay-Account");
                if (expected == null || expected.equals(request.getRemoteUser())) return true;
                response.setStatus(401);
                return false;
            }
        }).addPathPatterns("/api/**");
    }

    @Bean
    PasswordEncoder passwords() {
        return new BCryptPasswordEncoder();
    }

    private ProviderManager authenticateWith(UserDetailsService users, PasswordEncoder encoder) {
        var provider = new DaoAuthenticationProvider(users);
        provider.setPasswordEncoder(encoder);
        return new ProviderManager(provider);
    }

    @Bean
    InMemoryUserDetailsManager fixtures(PasswordEncoder passwords,
            @Value("${relay.demo.enabled:false}") boolean demo,
            @Value("${relay.demo.alice-password:}") String alice,
            @Value("${relay.demo.bob-password:}") String bob,
            @Value("${relay.demo.sam-password:}") String sam,
            @Value("${relay.demo.eve-password:}") String eve) {
        var users = new InMemoryUserDetailsManager();
        if (demo) {
            var entries = java.util.Map.of("alice", alice, "sam", sam, "bob", bob, "eve", eve);
            entries.forEach((name, password) -> {
                if (!password.isBlank()) {
                    users.createUser(User.withUsername(name).password(passwords.encode(password)).roles("USER").build());
                }
            });
        }
        return users;
    }

    // Only the explicit local demo supports switching fixture accounts per tab.
    // Basic credentials must never authenticate a registered database account.
    @Bean
    @Order(1)
    @ConditionalOnProperty(name="relay.demo.enabled", havingValue="true")
    SecurityFilterChain demoApi(HttpSecurity http, InMemoryUserDetailsManager fixtures,
            PasswordEncoder passwords) throws Exception {
        return http.securityMatcher(req -> req.getRequestURI().startsWith("/api/")
                        && req.getHeader("Authorization") != null)
                .authenticationManager(authenticateWith(fixtures, passwords))
                .authorizeHttpRequests(auth -> auth
                        .dispatcherTypeMatchers(DispatcherType.ASYNC).permitAll()
                        .anyRequest().authenticated())
                .httpBasic(b -> b.authenticationEntryPoint((req,res,ex) -> res.setStatus(401)))
                .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .csrf(csrf -> csrf.csrfTokenRepository(new HttpSessionCsrfTokenRepository()))
                .build();
    }

    /**
     * A demo visitor can open a second window as their teammate. Tabs share one cookie, so
     * the tab names its seat. The only other name accepted is the partner stored in the
     * session, and the change lasts for this request. Not a bean, as in SignInLimits.
     */
    private static OncePerRequestFilter seatFilter() {
        return new OncePerRequestFilter() {
            @Override protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                    FilterChain chain) throws ServletException, IOException {
                var seat = GuestSeat.of(SecurityContextHolder.getContext().getAuthentication());
                if (seat != null && seat.partner().equals(request.getHeader("X-Relay-Account"))) {
                    var context = SecurityContextHolder.createEmptyContext();
                    context.setAuthentication(GuestController.authentication(seat.other()));
                    SecurityContextHolder.setContext(context);
                }
                chain.doFilter(request, response);
            }
        };
    }

    @Bean
    SecurityFilterChain apiSecurity(HttpSecurity http, Accounts accounts,
            InMemoryUserDetailsManager fixtures, PasswordEncoder passwords, LiveDocuments live,
            SignInLimits limits, Guests guests, GuestLimits guestLimits) throws Exception {
        UserDetailsService users = name -> fixtures.userExists(name)
                ? fixtures.loadUserByUsername(name) : accounts.loadUserByUsername(name);
        return http.authenticationManager(authenticateWith(users, passwords))
                .authorizeHttpRequests(auth -> auth
                        // A dispatch only finishes a request that was authorized on arrival. Without
                        // this, signing out during a save would hide its committed result.
                        .dispatcherTypeMatchers(DispatcherType.ERROR, DispatcherType.ASYNC).permitAll()
                        .requestMatchers(HttpMethod.GET, "/api/csrf", "/api/session").permitAll()
                        .requestMatchers(HttpMethod.POST, "/api/invitations/accept", "/api/invitations/preview",
                                "/api/demo").permitAll()
                        .requestMatchers("/api/**").authenticated()
                        .requestMatchers(HttpMethod.GET, "/**").permitAll()
                        .anyRequest().denyAll())
                .requestCache(c -> c.disable())
                .sessionManagement(s -> s.sessionFixation(f -> f.newSession()))
                .addFilterBefore(limits.filter(), UsernamePasswordAuthenticationFilter.class)
                .addFilterBefore(guestLimits.filter(), CsrfFilter.class)
                .addFilterAfter(seatFilter(), CsrfFilter.class)
                .formLogin(f -> f.loginProcessingUrl("/api/login")
                        .successHandler((req,res,auth) -> {
                            limits.succeeded(limits.address(req), SignInLimits.username(req));
                            req.getSession().setAttribute(SessionLease.KEY, new SessionLease(live));
                            res.setStatus(HttpServletResponse.SC_NO_CONTENT);
                        })
                        .failureHandler((req,res,ex) -> {
                            if (ex instanceof AuthenticationServiceException) {
                                limits.notChecked(limits.address(req), SignInLimits.username(req));
                            }
                            res.setStatus(401);
                        })
                        .permitAll())
                .logout(logout -> logout.logoutUrl("/api/logout")
                        .addLogoutHandler((req,res,auth) -> {
                            var seat = GuestSeat.of(auth);
                            if (seat == null) return;
                            try {
                                guests.end(seat);
                            } catch (DataAccessException unavailable) {
                                // Still sign out. The workspace expires by itself.
                            }
                        })
                        .logoutSuccessHandler((req,res,auth) -> res.setStatus(204)))
                .exceptionHandling(errors -> errors.authenticationEntryPoint((req,res,err) -> res.setStatus(401)))
                .build();
    }
}

@RestController
class SessionController {
    record SessionInfo(boolean demo, String username, boolean guests, GuestController.Info guest) {}

    private final Guests guests;

    SessionController(Guests guests) {
        this.guests = guests;
    }

    @GetMapping("/api/session")
    SessionInfo session(Principal principal, @Value("${relay.demo.enabled:false}") boolean demo) {
        return new SessionInfo(demo, principal == null ? null : principal.getName(),
                guests.enabled(), GuestController.Info.of(GuestSeat.of(principal)));
    }
}
