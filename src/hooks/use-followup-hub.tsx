import { useEffect, useRef } from 'react';
import * as signalR from '@microsoft/signalr';
import { apiUrl } from '@/lib/api';
import { dispatchFollowUp } from '@/lib/followUpEventBus';

/**
 * Hook for maintaining a persistent SignalR connection to receive AI-generated follow-up questions.
 * 
 * Specification:
 * 1. Establish a single SignalR connection ONCE after user logs in
 * 2. Pass JWT token in query string: /api/followUpQuestionHub?access_token=<jwt>
 * 3. Listen for ReceiveFollowUpQuestion events
 * 4. Update UI when events arrive
 * 5. Maintain connection for entire user session with auto-reconnect
 * 
 * Note: User answers are sent via HTTP POST, not SignalR. The backend will
 * automatically push the next question through the already-open connection.
 */
export function useFollowUpHub(enabled: boolean, token: string | null) {
  const connRef = useRef<signalR.HubConnection | null>(null);
  const lastTokenRef = useRef<string | null>(null);

  useEffect(() => {
    // If not enabled or token is missing, don't proceed
    if (!enabled || !token) {
      console.log('FollowUpHub: Skipping connection', { enabled, hasToken: !!token });
      return;
    }

    // If token hasn't changed, don't attempt to reconnect
    if (lastTokenRef.current === token) {
      console.log('FollowUpHub: Token unchanged, skipping reconnect');
      return;
    }

    // Token has changed or this is first attempt
    console.log('FollowUpHub: Token available, establishing connection', { 
      isFirstAttempt: !lastTokenRef.current,
      previousToken: lastTokenRef.current ? '***' : 'none',
      currentToken: token ? '***' : 'none',
    });
    lastTokenRef.current = token;

    let cancelled = false;

    const initConnection = async () => {
      try {
        // Build hub URL directly with JWT token in query string
        const hubBaseUrl = apiUrl('api/followUpQuestionHub');
        const hubUrlWithToken = `${hubBaseUrl}?access_token=${encodeURIComponent(token)}`;
        
        console.log('FollowUpHub: Connecting to', hubBaseUrl, '(with token)');

        // Create SignalR connection
        const connection = new signalR.HubConnectionBuilder()
          .withUrl(hubUrlWithToken, {
            skipNegotiation: true, // We're passing token directly in URL, no negotiation needed
            transport: signalR.HttpTransportType.WebSockets,
          })
          .withAutomaticReconnect([
            0,     // No delay on first reconnect
            3000,  // 3 second delay
            5000,  // 5 second delay
            10000, // 10 second delay
            30000, // 30 second delay (max)
          ])
          .configureLogging(signalR.LogLevel.Information)
          .build();

        // Register connection event handlers
        connection.onreconnecting((error) => {
          console.log('FollowUpHub: Reconnecting...', error);
        });

        connection.onreconnected((connectionId) => {
          console.log('FollowUpHub: Reconnected with connection ID:', connectionId);
        });

        connection.onclose((error) => {
          console.log('FollowUpHub: Connection closed', error);
        });

        // Register the ReceiveFollowUpQuestion event handler
        connection.on('ReceiveFollowUpQuestion', (payload: any) => {
          try {
            console.log('FollowUpHub: ReceiveFollowUpQuestion event received', {
              biographyMilestoneId: payload?.biographyMilestoneId,
              aiQuestionLength: payload?.aiQuestion ? String(payload.aiQuestion).length : 0,
              aiQuestionPreview: payload?.aiQuestion ? String(payload.aiQuestion).substring(0, 100) : 'empty',
              payloadKeys: Object.keys(payload || {}),
            });

            // Extract aiQuestion from payload
            const aiQuestion = payload?.aiQuestion;

            if (aiQuestion) {
              // Dispatch follow-up event with the received question
              const detail = {
                userId: payload?.userId ?? null,
                biographyMilestoneId: payload?.biographyMilestoneId ?? null,
                aiQuestion: aiQuestion,
                raw: payload,
              };
              
              console.log('FollowUpHub: Dispatching follow-up question for milestone', detail.biographyMilestoneId);
              dispatchFollowUp(detail);
            } else {
              console.warn('FollowUpHub: Received ReceiveFollowUpQuestion event but aiQuestion was empty', payload);
            }
          } catch (e) {
            console.error('FollowUpHub: Error processing ReceiveFollowUpQuestion', e);
          }
        });

        if (cancelled) {
          await connection.stop();
          return;
        }

        // Start the connection
        console.log('FollowUpHub: Starting connection...');
        await connection.start();
        console.log('FollowUpHub: Connection established successfully');
        connRef.current = connection;
      } catch (error: any) {
        console.error('FollowUpHub: Failed to establish connection', error);
        connRef.current = null;
      }
    };

    initConnection();

    return () => {
      cancelled = true;
      // Note: We don't stop the connection here on unmount.
      // The connection should persist for the entire user session.
      // It will be cleaned up when the user logs out.
    };
  }, [enabled, token]);

  // Cleanup on component unmount (when user logs out)
  useEffect(() => {
    return () => {
      if (connRef.current) {
        try {
          connRef.current.stop();
          console.log('FollowUpHub: Connection stopped on logout');
        } catch (e) {
          console.error('FollowUpHub: Error stopping connection', e);
        }
        connRef.current = null;
      }
      lastTokenRef.current = null;
    };
  }, []);
}
